# app.py
# ================================
# inDrive GeoTracks — backend (Flask)
# Полная версия: загрузка CSV, агрегаты, API для всех вкладок
# ================================

from __future__ import annotations
from flask import Flask, render_template, request, jsonify
import pandas as pd
import numpy as np
import io, math, time, traceback
import h3  # v3 или v4 — ниже есть совместимые обёртки
from sklearn.neighbors import BallTree
import math, heapq
from datetime import datetime
try:
    from h3 import h3
except Exception:
    import h3
ROAD_A = None   # массив концов сегментов: [[latA, lonA], ...]  (в градусах)
ROAD_B = None   # массив концов сегментов: [[latB, lonB], ...]  (в градусах)

# -----------------------------------------------------------
# Внешние модули проекта (как у тебя в папке src/)
# Если по какой-то причине их нет — бросим понятную ошибку.
# -----------------------------------------------------------
try:
    from src.processing import (
        parse_trips,     # нормализация «сырых» поездок
        attach_h3,       # добавление H3 ячеек (start/end) к поездкам
        demand_by_hour,  # агрегаты спроса по часам
        od_matrix,       # OD-матрица (h3_from -> h3_to)
        explode_all,     # точки и сегменты (lat/lon/t)
    )
    from src.anomaly import (
        segment_speed,     # посегментная скорость
        safety_beacons,    # «маяки безопасности»
        route_outlier_scores,  # скоринг аномальных поездок (для списка)
    )
    from src.demand import (
        hourly_forecast,        # почасовой прогноз
        allocation_suggestion,  # базовая выдача водителей
    )
except Exception as e:  # pragma: no cover
    raise RuntimeError(
        "Не найдены модули из папки src/. "
        "Убедись, что структура проекта сохранена. Ошибка: %s" % e
    )

# ======================
# H3 v3/v4 совместимость
# ======================
def h3_cell_to_center(cell: str):
    if hasattr(h3, "h3_to_geo"):       # старые версии h3-py
        lat, lon = h3.h3_to_geo(cell)
    else:                              # новые версии (uber/h3)
        lat, lon = h3.cell_to_latlng(cell)
    return float(lat), float(lon)

def h3_cell_boundary(cell: str):
    if hasattr(h3, "h3_to_geo_boundary"):
        return h3.h3_to_geo_boundary(cell)
    return h3.cell_to_boundary(cell, False)

def h3_k_ring(cell: str, k: int):
    if hasattr(h3, "k_ring"):
        return set(h3.k_ring(cell, k))
    return set(h3.grid_disk(cell, k))

def h3_parent(cell: str, res: int):
    if hasattr(h3, "h3_to_parent"):
        return h3.h3_to_parent(cell, res)
    return h3.cell_to_parent(cell, res)

def h3_from_latlng(lat: float, lon: float, res: int):
    if hasattr(h3, "geo_to_h3"):
        return h3.geo_to_h3(lat, lon, res)
    return h3.latlng_to_cell(lat, lon, res)

# ===============
# Flask-приложение
# ===============
app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 256 * 1024 * 1024  # до 256 МБ

# =========================
# Глобальные кэши/агрегаты
# =========================
df_raw: pd.DataFrame | None = None  # исходные поездки после upload
df: pd.DataFrame | None = None      # нормализованные поездки
pts: pd.DataFrame | None = None     # взорванные точки
seg: pd.DataFrame | None = None     # сегменты с скоростями

# спрос (старт/финиш) по часам: колонки -> [h3, hour, count]
demand_start: pd.DataFrame | None = None
demand_end: pd.DataFrame | None = None

# OD/прогнозы/скорости (для других вкладок)
od: pd.DataFrame | None = None
forecast: pd.DataFrame | None = None
spd_seg: pd.DataFrame | None = None
speed_base_df: pd.DataFrame | None = None
speed_hour_df: pd.DataFrame | None = None

# ---------------------------
# Road-snapping (для красоты)
# ---------------------------
ROAD_TREE: BallTree | None = None
ROAD_RAD = None
ROAD_DIR = None
ROAD_WBASE = None

def _bearing(lat1, lon1, lat2, lon2):
    p1, p2 = np.radians(lat1), np.radians(lat2)
    dlon = np.radians(lon2 - lon1)
    y = np.sin(dlon) * np.cos(p2)
    x = np.cos(p1) * np.cos(p2) * np.cos(dlon) + np.sin(p1) * np.sin(p2)
    return (np.degrees(np.arctan2(y, x)) + 360.0) % 360.0

def _build_road_index(seg_df: pd.DataFrame):
    """Индекс «дорог» из сегментов: BallTree по серединам,
    но храним и концы сегментов, чтобы уметь проектировать точку на сам сегмент."""
    global ROAD_TREE, ROAD_RAD, ROAD_DIR, ROAD_WBASE, ROAD_A, ROAD_B
    ROAD_TREE = ROAD_RAD = ROAD_DIR = ROAD_WBASE = ROAD_A = ROAD_B = None
    if seg_df is None or seg_df.empty:
        return

    s = seg_df.copy()
    # немножко чистим шум: очень медленно/быстро и резкие скачки
    s = s[(s["kmh"].between(8, 120)) & (s["delta_kmh"].abs() < 30)]
    if s.empty:
        return

    # концы сегментов (в градусах)
    A = s[["lat", "lon"]].to_numpy(float)
    B = s[["lat_next", "lon_next"]].to_numpy(float)
    ROAD_A = A
    ROAD_B = B

    # середины — для быстрого поиска кандидатов
    mid = (A + B) / 2.0
    ROAD_RAD = np.radians(mid)
    ROAD_TREE = BallTree(ROAD_RAD, metric="haversine")

    # направление сегмента (в градусах)
    ROAD_DIR = _bearing(A[:, 0], A[:, 1], B[:, 0], B[:, 1])

    # «правдоподобность» сегмента по плотности/скорости/плавности
    h10 = [h3_from_latlng(a, b, 10) for a, b in zip(mid[:, 0], mid[:, 1])]
    dens = pd.Series(h10).value_counts().to_dict()
    dens_w = np.array([dens[x] for x in h10], dtype=float)
    dens_w = dens_w / (dens_w.max() + 1e-9)

    spd = s["kmh"].to_numpy().clip(0, 140)
    spd_w = 1.0 - np.minimum(1.0, np.abs(spd - 40.0) / 40.0)

    dkmh = s["delta_kmh"].fillna(0).to_numpy()
    smooth_w = np.exp(-(dkmh / 30.0) ** 2)

    ROAD_WBASE = dens_w * spd_w * smooth_w

def _snap_to_road(lat: float, lon: float, bearing: float | None = None,
                  k: int = 120, radius_m: float = 250.0, radius_max_m: float = 800.0,
                  force: bool = False):
    """
    Точка -> ближайшая точка на дорожном сегменте из ваших геотреков.
    • force=True — всегда притягиваем к лучшему сегменту (без «порогов отказа»).
    • В обычном режиме, если ближайший осмысленный сегмент слишком далеко,
      возвращаем исходную точку (чтобы не прыгать на чужие улицы).
    """
    if (ROAD_TREE is None) or (ROAD_RAD is None) or (ROAD_A is None) or (ROAD_B is None):
        return float(lat), float(lon)

    def _project_on_segment(latp, lonp, a_lat, a_lon, b_lat, b_lon):
        R = 6371000.0
        lat0 = math.radians(latp)
        Ax = (a_lon - lonp) * math.cos(lat0) * R
        Ay = (a_lat - latp) * R
        Bx = (b_lon - lonp) * math.cos(lat0) * R
        By = (b_lat - latp) * R
        ABx, ABy = (Bx - Ax), (By - Ay)
        APx, APy = (-Ax), (-Ay)
        denom = ABx * ABx + ABy * ABy + 1e-12
        t = max(0.0, min(1.0, (APx * ABx + APy * ABy) / denom))
        Px, Py = Ax + ABx * t, Ay + ABy * t
        dist_m = math.hypot(Px, Py)
        plon = lonp + Px / (R * math.cos(lat0))
        plat = latp + Py / R
        return float(plat), float(plon), float(dist_m)

    # кандидаты по радиусу
    q = np.radians([[lat, lon]])
    r = radius_m / 6_371_000.0
    idx, _ = ROAD_TREE.query_radius(q, r=r, return_distance=True, sort_results=True)
    idx = idx[0]
    if idx.size == 0:
        r2 = radius_max_m / 6_371_000.0
        idx, _ = ROAD_TREE.query_radius(q, r=r2, return_distance=True, sort_results=True)
        idx = idx[0]
    if idx.size == 0:
        _, idx = ROAD_TREE.query(q, k=min(k, ROAD_RAD.shape[0]))
        idx = idx[0]

    # выравнивание по направлению
    if bearing is None:
        align_arr = np.ones(len(idx), dtype=float)
    else:
        ang = np.abs((ROAD_DIR[idx] - bearing + 180) % 360 - 180)
        align_arr = (1.0 + np.cos(np.radians(ang))) / 2.0

    best_score, best_lat, best_lon, best_d = -1.0, float(lat), float(lon), 1e12
    for j, seg_i in enumerate(idx):
        a_lat, a_lon = float(ROAD_A[seg_i][0]), float(ROAD_A[seg_i][1])
        b_lat, b_lon = float(ROAD_B[seg_i][0]), float(ROAD_B[seg_i][1])
        plat, plon, d_m = _project_on_segment(lat, lon, a_lat, a_lon, b_lat, b_lon)
        w_dist = 1.0 / (d_m + 5.0) ** 2
        score = float(ROAD_WBASE[seg_i]) * w_dist * float(align_arr[j])
        if score > best_score:
            best_score = score
            best_lat, best_lon = plat, plon
            best_d = d_m

    # обычный режим — «не тянем» слишком далеко
    if not force and best_d > 45.0:
        return float(lat), float(lon)

    return float(best_lat), float(best_lon)

def haversine_m(lat1, lon1, lat2, lon2):
    R = 6371000.0
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2-lat1)
    dl   = math.radians(lon2-lon1)
    a = math.sin(dphi/2)**2 + math.cos(phi1)*math.cos(phi2)*math.sin(dl/2)**2
    return 2*R*math.asin(math.sqrt(a))


# =======================================
# Road graph (собственный граф из сегментов)
# =======================================
GRAPH_NODES = None      # np.array [[lat, lon]] в радианах
GRAPH_KD: BallTree | None = None  # BallTree по узлам (радианы)
GRAPH_ADJ = None        # dict: u -> list[(v, length_m, risk)]
GRAPH_LOOKUP = None     # dict: u -> dict[v] -> (length_m, risk)
RISK_MAP: dict[str, float] = {}   # h3 -> 0..1 (для фоллбека)

def _build_graph_from_segments(seg_df: pd.DataFrame, res_risk: int = 8,
                               default_risk: float = 0.2):
    """
    Двухнаправленный граф из GPS-сегментов + аккуратные «сшивки».
    Сшивки: только до ~8–12 м и только если направление согласовано с
    доминирующими дорожными сегментами поблизости. В ребре храним флаг is_aux.
    """
    global GRAPH_NODES, GRAPH_KD, GRAPH_ADJ, GRAPH_LOOKUP, RISK_MAP
    GRAPH_NODES = GRAPH_KD = GRAPH_ADJ = GRAPH_LOOKUP = None
    if seg_df is None or seg_df.empty:
        return

    s = seg_df[["lat", "lon", "lat_next", "lon_next"]].dropna()
    if s.empty:
        return

    ptsA = s[["lat", "lon"]].to_numpy(float)
    ptsB = s[["lat_next", "lon_next"]].to_numpy(float)
    pts = np.vstack([ptsA, ptsB])

    q = np.round(pts, 5)  # ~1 м
    _, idx_unique = np.unique(q, axis=0, return_index=True)
    uniq = pts[idx_unique]                           # [N,2] в градусах

    GRAPH_NODES = np.radians(uniq)                   # радианы
    GRAPH_KD = BallTree(GRAPH_NODES, metric="haversine")
    key2id = {tuple(x): i for i, x in enumerate(np.round(uniq, 5))}

    # базовая карта риска для фоллбека
    risk_map = {}
    try:
        if speed_hour_df is not None and speed_base_df is not None:
            join = speed_hour_df.merge(speed_base_df, on="h3", how="left")
            join = join[pd.notnull(join["kmh_hour"]) & pd.notnull(join["kmh_base"])].copy()
            join["sev"] = (join["kmh_base"] - join["kmh_hour"]) / join["kmh_base"].clip(lower=10.0)
            join["sev"] = join["sev"].clip(lower=0, upper=1)
            for _, row in join.groupby("h3")["sev"].mean().reset_index().iterrows():
                risk_map[row["h3"]] = float(row["sev"])
    except Exception:
        pass
    RISK_MAP = risk_map

    adj: dict[int, list[tuple]] = {}
    lookup: dict[int, dict[int, tuple]] = {}

    def _add_edge(u: int, v: int, L: float, r: float, is_aux: bool):
        if u == v:
            return
        d = lookup.setdefault(u, {})
        best = d.get(v)
        if best is None or L < best[0]:
            d[v] = (float(L), float(r), bool(is_aux))
        adj[u] = [(vv, vals[0], vals[1], vals[2]) for vv, vals in d.items()]

    # основные ребра из сегментов
    for _, row in s.iterrows():
        a = (round(float(row["lat"]), 5),      round(float(row["lon"]), 5))
        b = (round(float(row["lat_next"]), 5), round(float(row["lon_next"]), 5))
        if a not in key2id or b not in key2id:
            continue
        u, v = key2id[a], key2id[b]

        length = float(haversine_m(a[0], a[1], b[0], b[1]))
        mid_lat = (a[0] + b[0]) / 2.0
        mid_lon = (a[1] + b[1]) / 2.0
        try:
            hidx = h3_from_latlng(mid_lat, mid_lon, res_risk)
            risk = float(risk_map.get(hidx, default_risk))
        except Exception:
            risk = float(default_risk)

        _add_edge(u, v, length, risk, False)
        _add_edge(v, u, length, risk, False)

    # аккуратные «сшивки»: ≤ 14 м и по направлению (чуть мягче, чем было)
    try:
        rad = 14.0 / 6_371_000.0  # ~14 м (было 10)
        neigh_idx, neigh_dist = GRAPH_KD.query_radius(
            GRAPH_NODES, r=rad, return_distance=True, sort_results=True
        )
        for u, (idxs, dists) in enumerate(zip(neigh_idx, neigh_dist)):
            lat_u, lon_u = np.degrees(GRAPH_NODES[u]).tolist()
            for v, d in zip(idxs, dists):
                v = int(v)
                if v == u or v in lookup.get(u, {}):
                    continue
                L = float(d * 6_371_000.0)
                lat_v, lon_v = np.degrees(GRAPH_NODES[v]).tolist()

                # проверка направления по ROAD_DIR: допускаем расхождение не более 35°
                ok_dir = True
                try:
                    if ROAD_TREE is not None and ROAD_DIR is not None and ROAD_RAD is not None:
                        br = _bearing(lat_u, lon_u, lat_v, lon_v)
                        q = np.radians([[(lat_u + lat_v) / 2.0, (lon_u + lon_v) / 2.0]])
                        kq = min(8, ROAD_RAD.shape[0])
                        _, idx = ROAD_TREE.query(q, k=kq)
                        angs = np.abs((ROAD_DIR[idx[0]] - br + 180) % 360 - 180)
                        if float(angs.min()) > 35.0:
                            ok_dir = False
                except Exception:
                    pass
                if not ok_dir:
                    continue

                mid_lat = (lat_u + lat_v) / 2.0
                mid_lon = (lon_u + lon_v) / 2.0
                try:
                    hidx = h3_from_latlng(mid_lat, mid_lon, res_risk)
                    rsk = float(risk_map.get(hidx, default_risk))
                except Exception:
                    rsk = float(default_risk)

                _add_edge(u, v, L, rsk, True)
                _add_edge(v, u, L, rsk, True)
    except Exception:
        pass


    GRAPH_ADJ = adj
    GRAPH_LOOKUP = lookup


def _snap_point_to_graph(lat: float, lon: float, max_m: float | None = None):
    """Ближайший узел графа к произвольной точке.
    Если max_m=None — всегда возвращаем ближайший (без отсечки по дистанции)."""
    if GRAPH_KD is None or GRAPH_NODES is None:
        return None
    q = np.radians([[lat, lon]])
    dist, ind = GRAPH_KD.query(q, k=1)
    if max_m is not None:
        d_m = float(dist[0][0] * 6_371_000.0)
        if d_m > max_m:
            return None
    return int(ind[0][0])


def _route_astar_graph(u_start: int, u_goal: int, alpha: float = 1.0,
                       rmap: dict[str, float] | None = None,
                       strict_aux: bool = False,
                       beta_turn: float = 0.28,
                       avoid_th: float | None = None):
    """
    A*: стоимость ребра
      w = L*(1 + alpha*risk)            # длина + риск
          + turn_pen                    # штраф за излом траектории
          + aux_penalty                 # штраф за «сшивки» (короткие склейки)

    Важно: убрали фиксированную константу за ребро — она давала странные эффекты
    на рваных треках. Штрафы теперь масштабирутся длиной.
    """
    if GRAPH_NODES is None or GRAPH_ADJ is None:
        return None

    def heuristic(u: int) -> float:
        lat1, lon1 = np.degrees(GRAPH_NODES[u]).tolist()
        lat2, lon2 = np.degrees(GRAPH_NODES[u_goal]).tolist()
        return haversine_m(lat1, lon1, lat2, lon2)

    def _edge_unpack(edge):
        if len(edge) == 3:
            v, L, base_risk = edge; is_aux = False
        else:
            v, L, base_risk, is_aux = edge
        return int(v), float(L), float(base_risk), bool(is_aux)

    def _risk_for(u: int, v: int, base_risk: float) -> float:
        if not rmap:
            return float(base_risk)
        lat_u, lon_u = np.degrees(GRAPH_NODES[u]).tolist()
        lat_v, lon_v = np.degrees(GRAPH_NODES[v]).tolist()
        mid_lat = (lat_u + lat_v) / 2.0
        mid_lon = (lon_u + lon_v) / 2.0
        try:
            h = h3_from_latlng(mid_lat, mid_lon, 8)
            return float(rmap.get(h, base_risk))
        except Exception:
            return float(base_risk)

    g = {u_start: 0.0}
    came = {u_start: None}
    pq = [(heuristic(u_start), u_start)]
    visited = set()

    while pq:
        _, u = heapq.heappop(pq)
        if u in visited:
            continue
        visited.add(u)
        if u == u_goal:
            break

        for edge in GRAPH_ADJ.get(u, []):
            v, L, base_risk, is_aux = _edge_unpack(edge)
            if strict_aux and is_aux:
                continue

            r = _risk_for(u, v, base_risk)
            if (avoid_th is not None) and (r >= float(avoid_th)):
                continue

            # базовый вес: длина + риск
            w = L * (1.0 + alpha * r)

            # штраф «сшивок» — сильно дороже, чтобы не срезать дворами/дворовыми треками
            if is_aux:
                w += 0.8 * L + 25.0   # фикс + пропорционально длине

            # штраф поворота: избегаем зигзагов
            parent = came.get(u)
            if parent is not None:
                lat_p, lon_p = np.degrees(GRAPH_NODES[parent]).tolist()
                lat_u, lon_u = np.degrees(GRAPH_NODES[u]).tolist()
                lat_v, lon_v = np.degrees(GRAPH_NODES[v]).tolist()
                a1 = _bearing(lat_p, lon_p, lat_u, lon_u)
                a2 = _bearing(lat_u, lon_u, lat_v, lon_v)
                ang = abs((a2 - a1 + 180) % 360 - 180)  # 0..180
                # 0° -> 0, 90° -> 1, 180° -> 2
                turn_pen = (1.0 - math.cos(math.radians(ang))) * (0.18 * L)
                w += beta_turn * turn_pen

            ng = g[u] + w
            if v not in g or ng < g[v]:
                g[v] = ng
                came[v] = u
                heapq.heappush(pq, (ng + heuristic(v), v))

    if u_goal not in came:
        return None

    path = [u_goal]
    cur = u_goal
    while came[cur] is not None:
        cur = came[cur]
        path.append(cur)
    path.reverse()
    return path
def _dist_point_to_seg_m(p, a, b):
    # все точки — (lat, lon)
    lat0 = math.radians(p[0])
    R = 6_371_000.0
    Ax = (a[1] - p[1]) * math.cos(lat0) * R
    Ay = (a[0] - p[0]) * R
    Bx = (b[1] - p[1]) * math.cos(lat0) * R
    By = (b[0] - p[0]) * R
    ABx, ABy = (Bx - Ax), (By - Ay)
    APx, APy = (-Ax), (-Ay)
    denom = ABx*ABx + ABy*ABy + 1e-12
    t = max(0.0, min(1.0, (APx*ABx + APy*ABy) / denom))
    Px, Py = Ax + ABx*t, Ay + ABy*t
    return math.hypot(Px, Py)

def _desnake_poly(points: list[list[float]], eps_m: float = 7.0) -> list[list[float]]:
    if len(points) <= 2: return points
    out = [points[0]]
    for i in range(1, len(points)-1):
        a, p, b = out[-1], points[i], points[i+1]
        if _dist_point_to_seg_m(p, a, b) > eps_m:
            out.append(p)
    out.append(points[-1])
    return out

def _rdp_simplify(points: list[list[float]], eps_m: float = 9.0) -> list[list[float]]:
    if len(points) <= 2: return points
    # рекурсивный RDP в метрах
    def rdp(arr, s, e, keep):
        max_d, idx = 0.0, -1
        a, b = arr[s], arr[e]
        for i in range(s+1, e):
            d = _dist_point_to_seg_m(arr[i], a, b)
            if d > max_d:
                max_d, idx = d, i
        if max_d > eps_m and idx != -1:
            rdp(arr, s, idx, keep)
            rdp(arr, idx, e, keep)
        else:
            keep.add(s); keep.add(e)

    keep_idx = set()
    rdp(points, 0, len(points)-1, keep_idx)
    out = [points[i] for i in sorted(keep_idx)]
    return out


# --- NEW: устойчивый рендер без «змейки» ---
def _polyline_from_path_smooth(node_path: list[int],
                               step_m: float = 10.0,
                               dedup_m: float = 5.0) -> list[list[float]]:
    """
    Плотная полилиния по рёбрам графа с принудительным road-snap.
    Хитрости:
      • ограничиваем радиусы поиска (чтобы не прыгать далеко),
      • сглаживаем азимут (снижаем "пилу"),
      • удаляем почти дублирующиеся точки.
    """
    if not node_path or GRAPH_NODES is None:
        return []

    out: list[list[float]] = []
    prev: tuple[float, float] | None = None
    brg_prev: float | None = None

    def _smooth_bearing(cur: float, prev_brg: float | None) -> float:
        if prev_brg is None:
            return cur
        # сглаживаем разницу углов в диапазоне [-180..+180]
        diff = ((cur - prev_brg + 180.0) % 360.0) - 180.0
        return (prev_brg + 0.35 * diff) % 360.0  # чем меньше коэффициент, тем более гладко

    for i in range(1, len(node_path)):
        u, v = node_path[i - 1], node_path[i]
        lat1, lon1 = np.degrees(GRAPH_NODES[u]).tolist()
        lat2, lon2 = np.degrees(GRAPH_NODES[v]).tolist()

        L = haversine_m(lat1, lon1, lat2, lon2)
        n = max(1, int(L / max(8.0, step_m)))
        brg_edge = _bearing(lat1, lon1, lat2, lon2)

        for j in range(n):
            t = j / n
            lat = lat1 + (lat2 - lat1) * t
            lon = lon1 + (lon2 - lon1) * t

            brg_use = _smooth_bearing(brg_edge, brg_prev)
            # принудительный снап, но с «узким» радиусом — не прыгать на соседние улицы
            slat, slon = _snap_to_road(lat, lon,
                                       bearing=brg_use,
                                       radius_m=80.0,
                                       radius_max_m=160.0,
                                       force=True)

            if prev is None or haversine_m(prev[0], prev[1], slat, slon) >= dedup_m:
                out.append([float(slat), float(slon)])
                prev = (slat, slon)
                brg_prev = brg_use

    # финальная точка
    lat_end, lon_end = np.degrees(GRAPH_NODES[node_path[-1]]).tolist()
    if len(node_path) >= 2:
        lat_prev, lon_prev = np.degrees(GRAPH_NODES[node_path[-2]]).tolist()
        brg_last = _smooth_bearing(_bearing(lat_prev, lon_prev, lat_end, lon_end), brg_prev)
        slat, slon = _snap_to_road(lat_end, lon_end,
                                   bearing=brg_last,
                                   radius_m=80.0, radius_max_m=160.0,
                                   force=True)
    else:
        slat, slon = lat_end, lon_end

    if not out or haversine_m(out[-1][0], out[-1][1], slat, slon) >= 2.5:
        out.append([float(slat), float(slon)])

    return out
    
def _polyline_from_path(node_path: list[int],
                        step_m: float = 12.0,
                        max_snap_m: float = 6.0) -> list[list[float]]:
    """
    Строим плотную полилинию по рёбрам графа (из ваших геотреков).
    Снапим к ROAD_TREE только если поправка очень маленькая (<= max_snap_m),
    чтобы линия не «перепрыгивала» на соседние улицы/дворы.
    """
    if not node_path or GRAPH_NODES is None:
        return []

    out: list[list[float]] = []

    for i in range(1, len(node_path)):
        u, v = node_path[i - 1], node_path[i]
        lat1, lon1 = np.degrees(GRAPH_NODES[u]).tolist()
        lat2, lon2 = np.degrees(GRAPH_NODES[v]).tolist()

        L = haversine_m(lat1, lon1, lat2, lon2)
        n = max(1, int(L / max(8.0, step_m)))  # сгущаем каждые ~8–12 м
        brg = _bearing(lat1, lon1, lat2, lon2)

        for j in range(n):
            t = j / n
            lat = lat1 + (lat2 - lat1) * t
            lon = lon1 + (lon2 - lon1) * t

            # мягкий снап: только если сдвиг маленький
            if ROAD_TREE is not None and max_snap_m > 0:
                slat, slon = _snap_to_road(lat, lon, bearing=brg)
                if haversine_m(lat, lon, slat, slon) <= max_snap_m:
                    lat, lon = float(slat), float(slon)

            if not out or (round(out[-1][0], 6), round(out[-1][1], 6)) != (round(lat, 6), round(lon, 6)):
                out.append([float(lat), float(lon)])

    # финальная точка (с тем же мягким правилом)
    lat_end, lon_end = np.degrees(GRAPH_NODES[node_path[-1]]).tolist()
    if ROAD_TREE is not None and max_snap_m > 0 and len(node_path) >= 2:
        lat_prev, lon_prev = np.degrees(GRAPH_NODES[node_path[-2]]).tolist()
        brg_end = _bearing(lat_prev, lon_prev, lat_end, lon_end)
        slat, slon = _snap_to_road(lat_end, lon_end, bearing=brg_end)
        if haversine_m(lat_end, lon_end, slat, slon) <= max_snap_m:
            lat_end, lon_end = float(slat), float(slon)

    if not out or (round(out[-1][0], 6), round(out[-1][1], 6)) != (round(lat_end, 6), round(lon_end, 6)):
        out.append([float(lat_end), float(lon_end)])

    return out



# --------- вспомогательные для «умного» фоллбека ----------
def _risk_at(lat: float, lon: float, res_risk: int = 8, default_risk: float = 0.2) -> float:
    try:
        h = h3_from_latlng(lat, lon, res_risk)
        return float(RISK_MAP.get(h, default_risk))
    except Exception:
        return float(default_risk)

def _fallback_snap_polyline(lat1: float, lon1: float, lat2: float, lon2: float,
                            step_m: float = 40.0, res_risk: int = 8) -> dict:
    """
    Умный fallback: строим полилинию A→B, но каждую точку ПРИНУДИТЕЛЬНО
    притягиваем к ближайшему дорожному сегменту (force=True) с учётом направления.
    Поэтому даже в fallback линия идёт по дорогам, а не прямой через дворы.
    """
    L = haversine_m(lat1, lon1, lat2, lon2)

    # если индекса дорог нет — ничего не остаётся, только прямая
    if ROAD_TREE is None or ROAD_RAD is None:
        return {
            "mode": "fallback-line",
            "points": [[lat1, lon1], [lat2, lon2]],
            "length_km": L / 1000.0,
            "risk_cost": 0.0,
            "eta_min": (L / 1000.0) / 28.0 * 60.0
        }

    n = max(6, int(L / max(25.0, step_m)))
    brg = _bearing(lat1, lon1, lat2, lon2)

    pts: list[list[float]] = []
    length = 0.0
    risk_cost = 0.0
    prev = None

    for i in range(n + 1):
        t = i / n
        lat = lat1 + (lat2 - lat1) * t
        lon = lon1 + (lon2 - lon1) * t

        # ключевая разница: force=True => всегда прилипнем к лучшему сегменту поблизости
        slat, slon = _snap_to_road(lat, lon, bearing=brg, force=True)

        if prev is not None:
            ds = haversine_m(prev[0], prev[1], slat, slon)
            length += ds
            r = _risk_at(slat, slon, res_risk=res_risk, default_risk=0.2)
            risk_cost += r * ds

        if not pts or (round(pts[-1][0], 6), round(pts[-1][1], 6)) != (round(slat, 6), round(slon, 6)):
            pts.append([float(slat), float(slon)])
        prev = (slat, slon)

    return {
        "mode": "fallback-snap",
        "points": pts,
        "length_km": length / 1000.0,
        "risk_cost": risk_cost / 1000.0,
        "eta_min": (length / 1000.0) / 28.0 * 60.0
    }


def _beautify_path_coords(coords: list[list[float]], step_m: float = 60.0) -> list[list[float]]:
    """
    Берём координаты узлов графа и делаем плотную полилинию,
    прижимая каждую промежуточную точку к ближайшему road-сегменту.
    Так линия будет лежать на дорогах даже если узлы графа шумные.
    """
    if ROAD_TREE is None or not coords or len(coords) < 2:
        return coords

    out = []
    for i in range(len(coords) - 1):
        lat1, lon1 = coords[i]
        lat2, lon2 = coords[i + 1]
        L = haversine_m(lat1, lon1, lat2, lon2)
        n = max(1, int(L / max(30.0, step_m)))
        brg = _bearing(lat1, lon1, lat2, lon2)

        for k in range(n):
            t = k / n
            lat = lat1 + (lat2 - lat1) * t
            lon = lon1 + (lon2 - lon1) * t
            slat, slon = _snap_to_road(lat, lon, bearing=brg)
            if not out or (round(out[-1][0], 6), round(out[-1][1], 6)) != (round(slat, 6), round(slon, 6)):
                out.append([float(slat), float(slon)])

    # финальная точка
    slat, slon = _snap_to_road(coords[-1][0], coords[-1][1],
                               bearing=_bearing(coords[-2][0], coords[-2][1], coords[-1][0], coords[-1][1]))
    if not out or (round(out[-1][0], 6), round(out[-1][1], 6)) != (round(slat, 6), round(slon, 6)):
        out.append([float(slat), float(slon)])

    return out


def _risk_map_for(hour: int | None = None, dows: list[int] | None = None,
                  night_only: bool = False, kind: str = "both",
                  sev_min: float = 0.0) -> dict[str, float]:
    """
    Формируем карту риска: h3 -> severity [0..1] с фильтрами.
    kind: 'slow' (замедления), 'speed' (превышения), 'both' (макс из двух).
    """
    if speed_hour_df is None or speed_base_df is None:
        return {}

    join = speed_hour_df.copy()
    if hour is not None:
        join = join[join["hour"] == int(hour)]
    elif night_only:
        join = join[join["hour"].isin([22, 23, 0, 1, 2, 3, 4, 5])]
    if dows:
        join = join[join["dow"].isin([int(x) for x in dows])]

    join = join.merge(speed_base_df, on="h3", how="left")
    slow = ((join["kmh_base"] - join["kmh_hour"]) / join["kmh_base"].clip(lower=10.0)).clip(0, 1).fillna(0.0)
    fast = ((join["kmh_hour"] - join["kmh_base"]) / join["kmh_base"].clip(lower=10.0)).clip(0, 1).fillna(0.0)

    if kind == "slow":
        sev = slow
    elif kind == "speed":
        sev = fast
    else:
        sev = np.maximum(slow, 0.5 * fast)

    join = join.assign(sev=sev)
    if sev_min > 0:
        join = join[join["sev"] >= float(sev_min)]

    out = {}
    for _, r in join.groupby("h3")["sev"].mean().reset_index().iterrows():
        out[r["h3"]] = float(r["sev"])
    return out


# ================
# Сборка агрегатов
# ================
def _rebuild_all(df_raw_local: pd.DataFrame):
    """Полная пересборка агрегатов после загрузки файла."""
    df_local = attach_h3(parse_trips(df_raw_local), res=8)
    pts_local = explode_all(df_local)
    seg_local = segment_speed(pts_local)

    # спрос по часам — отдельно для стартов и финишей
    d_start = demand_by_hour(df_local, use_end=False)
    d_end   = demand_by_hour(df_local, use_end=True)

    od_local = od_matrix(df_local)
    forecast_local = hourly_forecast(d_start)

    # подготовка скоростей по часам (база vs час + день недели)
    spd = seg_local.copy()
    spd["h3"] = [h3_from_latlng(a, b, 8) for a, b in zip(spd["lat"], spd["lon"])]
    spd["hour"] = spd["t"].dt.hour
    spd["dow"]  = spd["t"].dt.dayofweek  # 0=Пн ... 6=Вс

    speed_base = spd.groupby("h3")["kmh"].mean().rename("kmh_base").reset_index()
    # ВАЖНО: теперь учитываем день недели тоже
    speed_hour = (spd.groupby(["h3", "hour", "dow"])["kmh"]
                     .mean().rename("kmh_hour").reset_index())

    _build_road_index(seg_local)
    _build_graph_from_segments(seg_local)  # <--- граф для роутинга по дорогам

    return (df_raw_local, df_local, pts_local, seg_local,
            d_start, d_end, od_local, forecast_local,
            spd, speed_base, speed_hour)

def _best_hour(dmd: pd.DataFrame) -> int:
    hc = dmd.groupby("hour")["count"].sum().sort_values(ascending=False)
    return int(hc.index[0]) if not hc.empty else 0

# Загрузка демо-датасета при старте
(df_raw, df, pts, seg,
 demand_start, demand_end, od, forecast,
 spd_seg, speed_base_df, speed_hour_df) = _rebuild_all(pd.read_csv("data/sample_trips.csv"))

# =========
# Web-страна
# =========
@app.route("/")
def index():
    return render_template("index.html")

# =========
# Upload CSV
# =========
@app.route("/upload", methods=["POST"])
def upload():
    global df_raw, df, pts, seg, demand_start, demand_end, od, forecast, spd_seg, speed_base_df, speed_hour_df
    if "file" not in request.files:
        return jsonify({"ok": False, "error": "Файл не передан"}), 400
    fs = request.files["file"]
    name = (fs.filename or "").strip()
    if not name.lower().endswith(".csv"):
        return jsonify({"ok": False, "error": "Ожидаем .csv"}), 400
    try:
        arr = fs.read()
        df_in = pd.read_csv(io.BytesIO(arr))
        (df_raw, df, pts, seg,
         demand_start, demand_end, od, forecast,
         spd_seg, speed_base_df, speed_hour_df) = _rebuild_all(df_in)
        return jsonify({"ok": True, "rows": int(len(df))})
    except Exception as e:
        return jsonify({"ok": False, "error": f"Ошибка парсинга: {e}"}), 400

# =========
# KPI карточки
# =========
@app.route("/api/kpis")
def api_kpis():
    trips = int(len(df)) if df is not None else 0
    hot_hexes = int(demand_start["h3"].nunique()) if demand_start is not None else 0
    be = safety_beacons(seg, res=9, profile="default", night_only=False) if seg is not None else pd.DataFrame()
    max_risk = float(round(be["risk_score"].max(), 3)) if not be.empty else 0.0
    anomalies = int(len(route_outlier_scores(df))) if df is not None else 0
    return jsonify({"trips": trips, "hot_hexes": hot_hexes, "top_risk": max_risk, "anomalies": anomalies})

# ===========
# Границы набора
# ===========
@app.route("/api/bounds")
def api_bounds():
    if df is None or df.empty:
        return jsonify({"ok": True, "bounds": [[53.20, 63.60],[53.25, 63.70]]})
    lat = pd.concat([df["lat_start"], df["lat_end"]], ignore_index=True)
    lon = pd.concat([df["lon_start"], df["lon_end"]], ignore_index=True)
    return jsonify({
        "ok": True,
        "bounds": [[float(lat.min()), float(lon.min())], [float(lat.max()), float(lon.max())]]
    })

# ======================
# Теплокарта (обновлено)
# ======================
@app.route("/api/demand")
def api_demand():
    """
    Параметры:
      - use_end: 0|1 (старт/финиш)
      - res: 7..10 — итоговая H3-разрешение
      - hour (приоритетнее), либо h_from & h_to + agg=sum|avg|max
      - top: лимит ячеек
    """
    use_end = request.args.get("use_end", "0") == "1"
    res = int(request.args.get("res", 8))
    res = int(np.clip(res, 5, 15))

    base = (demand_end if use_end else demand_start).copy()
    base["hour"] = pd.to_numeric(base["hour"], errors="coerce").fillna(-1).astype(int)

    hour_param = request.args.get("hour", None)
    h_from = request.args.get("h_from", None)
    h_to   = request.args.get("h_to", None)
    agg    = (request.args.get("agg", "sum") or "sum").lower()
    if agg not in ("sum","avg","max"): agg = "sum"

    if hour_param not in (None, ""):
        hours = [int(hour_param)]
    elif h_from not in (None,"") and h_to not in (None,""):
        a,b = int(h_from), int(h_to)
        if a<=b: hours = list(range(a,b+1))
        else:    hours = list(range(a,24))+list(range(0,b+1))
    else:
        hours = [_best_hour(base)]

    cur = base[base["hour"].isin(hours)].copy()
    if cur.empty:
        return jsonify({"hour": hours[0], "items": [], "meta": {"total": 0, "min": 0, "max": 0}})

    cur["h3p"] = [h3_parent(h, res) for h in cur["h3"]]
    if agg == "sum":
        cur = cur.groupby("h3p")["count"].sum().reset_index()
    elif agg == "avg":
        cur = cur.groupby("h3p")["count"].mean().reset_index()
    else:
        cur = cur.groupby("h3p")["count"].max().reset_index()
    cur = cur.rename(columns={"h3p":"h3"})
    cur = cur.sort_values("count", ascending=False)

    total = float(cur["count"].sum())
    min_v = float(cur["count"].min())
    max_v = float(cur["count"].max())

    top = int(request.args.get("top", 3000))
    cur = cur.head(max(1, top))

    return jsonify({
        "hour": hours[0],
        "hours": hours,
        "agg": agg,
        "res": int(res),
        "use_end": bool(use_end),
        "items": [{"h3": r["h3"], "count": float(r["count"])} for _, r in cur.iterrows()],
        "meta": {"total": total, "min": min_v, "max": max_v}
    })

# ======================
# Маяки безопасности
# ======================
@app.route("/api/safety_beacons")
def api_safety_beacons():
    profile = request.args.get("profile", "default")
    night = request.args.get("night", "0") == "1"
    be = safety_beacons(seg, res=9, profile=profile, night_only=night) if seg is not None else pd.DataFrame()
    items = []
    for _, r in be.iterrows():
        lat, lon = h3_cell_to_center(r["h3"])
        items.append({
            "h3": r["h3"],
            "lat": float(lat), "lon": float(lon),
            "risk_score": float(r["risk_score"]),
            "events": int(r.get("events", 0))
        })
    return jsonify({"items": items})

@app.route("/api/speed_anoms")
def api_speed_anoms():
    """Поиск участков, где средняя скорость (часовая) заметно ниже «базы»."""
    if spd_seg is None or speed_base_df is None or speed_hour_df is None:
        return jsonify({"items": []})
    join = speed_hour_df.merge(speed_base_df, on="h3", how="left")
    join["delta"] = join["kmh_hour"] - join["kmh_base"]
    join = join[join["delta"] < -5].copy()  # замедления
    items = []
    for _, r in join.iterrows():
        lat, lon = h3_cell_to_center(r["h3"])
        items.append({
            "h3": r["h3"],
            "lat": float(lat), "lon": float(lon),
            "hour": int(r["hour"]),
            "kmh_hour": float(r["kmh_hour"]),
            "kmh_base": float(r["kmh_base"]),
            "delta": float(r["delta"])
        })
    return jsonify({"items": items})

@app.route("/api/incidents")
def api_incidents():
    """
    Дорожные инциденты. По умолчанию берём участки с заметным отличием скорости от нормы.
    Поля:
      - lat, lon
      - severity: 0..1 (чем выше, тем серьёзнее)
      - kind: 'Замедление трафика' или 'Превышение скорости' (если присутствует в данных)
      - desc: текстовое описание
      - hour: 0..23 если доступно
      - dow: 0..6 или 1..7 если доступно
      - kmh_hour, kmh_base (числа, если есть)
    """
    global speed_hour_df, speed_base_df
    if speed_hour_df is None or speed_base_df is None:
        return jsonify({"items": []})

    join = speed_hour_df.merge(speed_base_df, on="h3", how="left", suffixes=("", "_base"))
    items = []
    for _, r in join.iterrows():
        h3i = r.get("h3")
        lat, lon = h3_cell_to_center(h3i)
        hour = int(r["hour"]) if "hour" in r and pd.notnull(r["hour"]) else None
        dow  = int(r["dow"])  if "dow"  in r and pd.notnull(r["dow"])  else None

        kmh_hour = float(r["kmh_hour"]) if "kmh_hour" in r and pd.notnull(r["kmh_hour"]) else None
        kmh_base = float(r["kmh_base"]) if "kmh_base" in r and pd.notnull(r["kmh_base"]) else None

        kind = None
        severity = None
        desc = None

        if kmh_hour is not None and kmh_base is not None:
            delta = kmh_hour - kmh_base
            if delta < -5:
                severity = max(0.0, min(1.0, (kmh_base - kmh_hour) / max(10.0, kmh_base)))
                kind = "Замедление трафика"
            elif delta > 5:
                ratio = (kmh_hour - kmh_base) / max(10.0, kmh_base)
                severity = max(0.0, min(1.0, 0.4 + 0.6*ratio))
                kind = "Превышение скорости"

            if kind:
                d_hour = f"час {hour}" if hour is not None else "час —"
                desc = f"{d_hour}, скорость {kmh_hour:.1f} км/ч (обычно {kmh_base:.1f})"

        if severity is not None and kind:
            items.append({
                "lat": float(lat), "lon": float(lon),
                "severity": float(severity),
                "kind": kind, "desc": desc,
                "hour": hour, "dow": dow,
                "kmh_hour": kmh_hour, "kmh_base": kmh_base
            })

    return jsonify({"items": items})

@app.route("/api/anomalies")
def api_anomalies():
    """Список аномальных поездок (id + score) — для левой панели."""
    if df is None or df.empty:
        return jsonify({"items": []})
    sc = route_outlier_scores(df)
    items = [{"trip_id": int(r["trip_id"]), "score": float(r["score"])} for _, r in sc.iterrows()]
    return jsonify({"items": items})

# --- Алиас: дорожные инциденты (на базе замедлений) ---
@app.route("/api/blackspots")
def api_blackspots():
    """
    Топ H3-ячееек с устойчиво высоким риском (по скорости как суррогату).
    Параметры: top (по умолчанию 100).
    """
    global speed_hour_df, speed_base_df
    if speed_hour_df is None or speed_base_df is None:
        return jsonify({"items": []})

    top_n = int(request.args.get("top", 100))
    join = speed_hour_df.merge(speed_base_df, on="h3", how="left", suffixes=("", "_base"))
    join = join[pd.notnull(join["kmh_hour"]) & pd.notnull(join["kmh_base"])].copy()
    join["sev"] = (join["kmh_base"] - join["kmh_hour"]) / join["kmh_base"].clip(lower=10.0)
    join["sev"] = join["sev"].clip(lower=0, upper=1)

    ag = join.groupby("h3").agg(avg_risk=("sev","mean"), n=("sev","size")).reset_index()
    ag = ag.sort_values("avg_risk", ascending=False).head(top_n)

    items = []
    for _, r in ag.iterrows():
        lat, lon = h3_cell_to_center(r["h3"])
        items.append({
            "h3": r["h3"],
            "lat": float(lat), "lon": float(lon),
            "risk": float(r["avg_risk"]),
            "count": int(r["n"])
        })
    return jsonify({"items": items})


# =========================
# Безопасный маршрут (по дорогам с каскадом)
# =========================
@app.route("/api/route_safe")
@app.route("/geo/route_safe")
def api_route_safe():
    """
    Безопасный маршрут по дорожному графу.
    По умолчанию strict=0 (разрешаем короткие «сшивки») — граф связнее.
    Можно передать:
      - alpha: вес риска в стоимости ребра (по умолчанию 1.0–1.1)
      - hour: 0..23, dow: список 0..6 через запятую — учёт времени
      - avoid|avoid_th: порог «жёсткого» избегания опасных h3 (0..1)
      - kind: 'slow' | 'speed' | 'both' — тип риска
      - night=1 — использовать ночные часы, если hour не задан
    Возвращаемые точки уже мягко «прилеплены» к дорогам (без зигзагов).
    """
    # --- вход ---
    try:
        lat1, lon1 = map(float, (request.args.get("from") or "").split(","))
        lat2, lon2 = map(float, (request.args.get("to") or "").split(","))
    except Exception:
        return jsonify({"points": [], "mode": "bad-input"})

    alpha   = float(request.args.get("alpha", 1.0))
    # ВАЖНО: теперь по умолчанию НЕ строгий режим — разрешаем «сшивки»
    strict  = (request.args.get("strict", "0") == "1")
    night   = (request.args.get("night", "0") == "1")
    kind    = (request.args.get("kind", "both") or "both").lower()
    sev_min = float(request.args.get("sev_min", 0.0))

    # Порог полного избегания «красных» ячеек
    avoid_str = request.args.get("avoid") or request.args.get("avoid_th")
    avoid_th = float(avoid_str) if avoid_str not in (None, "") else None

    hour_param = request.args.get("hour", None)
    dow_param  = request.args.get("dow", None)
    hour_i = None if hour_param in (None, "", "any") else int(hour_param)
    dows = None if dow_param in (None, "", "any") else [int(x) for x in str(dow_param).split(",") if x != ""]

    # --- карта риска под выбранные фильтры ---
    global RISK_MAP
    RISK_MAP = _risk_map_for(hour=hour_i, dows=dows, night_only=night, kind=kind, sev_min=sev_min)

    # --- гарантируем индексы/граф ---
    if GRAPH_NODES is None or GRAPH_ADJ is None:
        _build_graph_from_segments(seg)
    if ROAD_TREE is None:
        _build_road_index(seg)

    # Чуть увеличенный радиус — старт/финиш чаще приклеиваются к графу
    s = _snap_point_to_graph(lat1, lon1, max_m=650.0)
    t = _snap_point_to_graph(lat2, lon2, max_m=650.0)
    if s is None or t is None:
        fb = _fallback_snap_polyline(lat1, lon1, lat2, lon2)
        fb.update({"mode": "fallback", "fallback": "snap-failed", "n_nodes": 0, "n_points": len(fb.get("points", []))})
        return jsonify(fb)

    # --- поиск пути A* с учётом риска/поворотов/«сшивок» ---
    node_path = _route_astar_graph(
        s, t,
        alpha=alpha,
        rmap=RISK_MAP,
        strict_aux=strict,
        avoid_th=avoid_th,
        beta_turn=0.35
    )
    if not node_path:
        fb = _fallback_snap_polyline(lat1, lon1, lat2, lon2)
        fb.update({"mode": "fallback", "fallback": "path-not-found", "n_nodes": 0, "n_points": len(fb.get("points", []))})
        return jsonify(fb)

    # --- длина и риск вдоль найденного пути ---
    length_m, risk_cost = 0.0, 0.0
    for i in range(1, len(node_path)):
        u, v = node_path[i - 1], node_path[i]
        vals = GRAPH_LOOKUP.get(u, {}).get(v)
        if vals is None:
            lat_u, lon_u = np.degrees(GRAPH_NODES[u]).tolist()
            lat_v, lon_v = np.degrees(GRAPH_NODES[v]).tolist()
            L = haversine_m(lat_u, lon_u, lat_v, lon_v)
            base_r = 0.2
        else:
            L, base_r, _is_aux = vals

        lat_u, lon_u = np.degrees(GRAPH_NODES[u]).tolist()
        lat_v, lon_v = np.degrees(GRAPH_NODES[v]).tolist()
        mid_lat = (lat_u + lat_v) / 2.0
        mid_lon = (lon_u + lon_v) / 2.0
        try:
            h = h3_from_latlng(mid_lat, mid_lon, 8)
            r = float(RISK_MAP.get(h, base_r))
        except Exception:
            r = float(base_r)

        length_m += float(L)
        risk_cost += float(L) * r

    # --- визуализация: аккуратная полилиния по рёбрам графа ---
    # мягкий снап к дорогам только если поправка ≤ 5 м — без «змейки»
    pts = _polyline_from_path_smooth(node_path, step_m=10.0, dedup_m=5.0)
    # анти-змейка: убираем мелкие изломы и упрощаем траекторию
    pts = _desnake_poly(pts, eps_m=7.0)
    pts = _rdp_simplify(pts, eps_m=9.0)

    return jsonify({
        "mode": "graph",
        "points": pts,
        "length_km": length_m / 1000.0,
        "risk_cost": risk_cost / 1000.0,
        "eta_min": (length_m / 1000.0) / 28.0 * 60.0,
        "n_nodes": len(node_path),
        "n_points": len(pts),
        "fallback": None
    })




# ======================
# «Пункты встречи» (overlay)
# ======================
@app.route("/api/meeting_points")
def api_meeting_points():
    be = safety_beacons(seg, res=9, profile="default", night_only=False) if seg is not None else pd.DataFrame()
    if demand_start is None or demand_start.empty:
        return jsonify({"items": []})
    agg = demand_start.groupby("h3")["count"].sum().rename("total").reset_index()
    dfm = agg.merge(be[["h3", "risk_score"]], on="h3", how="left")
    dfm["risk_score"] = dfm["risk_score"].fillna(0)
    dfm["score"] = dfm["total"] / (1 + dfm["risk_score"])
    dfm = dfm.sort_values("score", ascending=False).head(30)
    items = []
    for _, r in dfm.iterrows():
        lat, lon = h3_cell_to_center(r["h3"])
        items.append({
            "h3": r["h3"], "lat": float(lat), "lon": float(lon),
            "score": float(r["score"]), "total": int(r["total"]), "risk": float(r["risk_score"])
        })
    return jsonify({"items": items})

# ======================
# Распределение водителей
# ======================

def _parse_bbox(s: str | None):
    """Строка 'y1,x1,y2,x2' -> нормализованный bbox (ymin,xmin,ymax,xmax)."""
    if not s: return None
    try:
        y1, x1, y2, x2 = [float(z) for z in str(s).split(',')]
        return (min(y1, y2), min(x1, x2), max(y1, y2), max(x1, x2))
    except Exception:
        return None

def _with_centers(df_in: pd.DataFrame) -> pd.DataFrame:
    """Добавляет lat/lon центров H3 в таблицу со столбцом 'h3'."""
    d = df_in.copy()
    latlon = d['h3'].apply(lambda h: h3_cell_to_center(h))
    d['lat'] = [a for a, b in latlon]
    d['lon'] = [b for a, b in latlon]
    return d


@app.route("/api/alloc")
def api_alloc():
    """
    Базовая выдача: пропорционально спросу на выбранный час.
    Дополнительно:
      - auto=1 & mu=1.3  => N считается из данных как total_count / mu
      - bbox=y1,x1,y2,x2 => ограничение расчёта видимой областью карты
    """
    if demand_start is None or demand_start.empty:
        return jsonify({"items": []})

    # Час
    hour = request.args.get("hour", "current")
    if hour == "current":
        hour = _best_hour(demand_start)
    else:
        hour = int(hour)

    # База по часу
    base = demand_start[demand_start["hour"] == hour][["h3","count"]].copy()
    if base.empty:
        return jsonify({"hour": int(hour), "items": []})

    # Ограничение областью карты (по центрам H3)
    bbox = _parse_bbox(request.args.get("bbox"))
    if bbox:
        y1, x1, y2, x2 = bbox
        base = _with_centers(base)
        base = base[(base["lat"] >= y1) & (base["lat"] <= y2) &
                    (base["lon"] >= x1) & (base["lon"] <= x2)]
        if base.empty:
            return jsonify({"hour": int(hour), "items": []})

    # Auto-N или ручной N
    auto = (request.args.get("auto", "0") == "1")
    if auto:
        mu = float(request.args.get("mu", 1.3))
        total = float(base["count"].sum())
        n = int(max(1, round(total / max(0.1, mu))))
    else:
        n = int(request.args.get("n", 100))

    # Расчёт долей и водителей
    base = base.sort_values("count", ascending=False)
    total = base["count"].sum()
    if total <= 0:
        return jsonify({"hour": int(hour), "items": []})

    base["share"] = base["count"] / total
    base["drivers"] = (base["share"] * n).round().astype(int)

    items = []
    for _, r in base.iterrows():
        lat, lon = h3_cell_to_center(r["h3"])
        items.append({
            "h3": r["h3"], "lat": float(lat), "lon": float(lon),
            "drivers": int(r["drivers"]), "count": float(r["count"])
        })
    return jsonify({"hour": int(hour), "items": items})

@app.route("/api/alloc_safe")
def api_alloc_safe():
    """
    Safety-aware: уменьшаем долю high-risk ячеек.
    Параметры:
      - auto=1 & mu=...  => Auto-N
      - bbox=y1,x1,y2,x2 => ограничение областью карты
      - alpha            => можно не передавать (по умолчанию 0.3)
    """
    if demand_start is None or demand_start.empty:
        return jsonify({"items": []})

    # Час
    hour = request.args.get("hour", "current")
    if hour == "current":
        hour = _best_hour(demand_start)
    else:
        hour = int(hour)

    # Риск + база по часу
    base = demand_start[demand_start["hour"] == hour][["h3","count"]].copy()
    if base.empty:
        return jsonify({"hour": int(hour), "items": []})

    risk = safety_beacons(seg, res=9, profile="default", night_only=False)
    base = base.merge(risk[["h3", "risk_score"]], on="h3", how="left").fillna({"risk_score": 0})

    # Ограничение областью карты
    bbox = _parse_bbox(request.args.get("bbox"))
    if bbox:
        y1, x1, y2, x2 = bbox
        base = _with_centers(base)  # добавим lat/lon чтобы отфильтровать
        base = base[(base["lat"] >= y1) & (base["lat"] <= y2) &
                    (base["lon"] >= x1) & (base["lon"] <= x2)]
        if base.empty:
            return jsonify({"hour": int(hour), "items": []})

    # Auto-N или ручной N
    auto = (request.args.get("auto", "0") == "1")
    if auto:
        mu = float(request.args.get("mu", 1.3))
        total = float(base["count"].sum())
        n = int(max(1, round(total / max(0.1, mu))))
    else:
        n = int(request.args.get("n", 100))

    # Вес с учётом риска (alpha можно не передавать; дефолт 0.3)
    alpha = float(request.args.get("alpha", 0.3))
    base["weight"] = base["count"] / (1 + alpha * base["risk_score"])
    s = base["weight"].sum()
    if s <= 0:
        return jsonify({"hour": int(hour), "items": []})
    base["drivers"] = (base["weight"] / s * n).round().astype(int)

    items = []
    for _, r in base.iterrows():
        lat, lon = h3_cell_to_center(r["h3"])
        items.append({
            "h3": r["h3"], "lat": float(lat), "lon": float(lon),
            "drivers": int(r["drivers"]), "count": float(r["count"]), "risk": float(r["risk_score"])
        })
    return jsonify({"hour": int(hour), "alpha": float(alpha), "items": items})

# ======================
# Surge-кандидаты (MVP)
# ======================
@app.route("/api/surge_candidates")
def api_surge_candidates():
    """Ищем ячейки, где прогноз спроса на выбранный час выше обычного уровня (медианы)."""
    hour = int(request.args.get("hour", _best_hour(demand_start)))
    if demand_start is None or demand_start.empty:
        return jsonify({"items": []})
    med = demand_start.groupby("h3")["count"].median().rename("med").reset_index()
    cur = demand_start[demand_start["hour"] == hour][["h3", "count"]].rename(columns={"count": "cur"})
    dfm = cur.merge(med, on="h3", how="left").fillna({"med": 0})
    dfm["index"] = dfm.apply(lambda r: (r["cur"] / r["med"]) if r["med"] > 0 else 1.0, axis=1)
    dfm["coef"] = np.where(dfm["index"] >= 1.5, 1.8, 1.0)
    items = []
    for _, r in dfm.iterrows():
        lat, lon = h3_cell_to_center(r["h3"])
        items.append({
            "h3": r["h3"], "lat": float(lat), "lon": float(lon),
            "index": float(r["index"]), "coef": float(r["coef"])
        })
    return jsonify({"hour": int(hour), "items": items})

# ======================
# Гарантия покрытия
# ======================
@app.route("/api/cover")
def api_cover():
    """k-медоидов на сетке H3: выбираем k опорных ячеек + оцениваем покрытие внутри R k-rings."""
    k = int(request.args.get("k", 50))
    R = int(request.args.get("R", 1))
    hour = request.args.get("hour", "best")

    base = demand_start.copy()
    if hour != "best":
        try:
            h = int(hour)
            base = base[base["hour"] == h].copy()
        except Exception:
            pass

    if base.empty:
        return jsonify({"cover": 0.0, "wait_min": 0.0, "centers": []})

    w = base.groupby("h3")["count"].sum().rename("w").reset_index()
    w = w.sort_values("w", ascending=False).head(4000)

    centers = w.head(k)["h3"].tolist()

    covered = set()
    for c in centers:
        covered |= h3_k_ring(c, R)

    w["covered"] = w["h3"].isin(covered).astype(int)
    W = w["w"].sum()
    C = w[w["covered"] == 1]["w"].sum()
    cover = float(C / W) if W > 0 else 0.0

    wait_min = float(max(0.0, (R * 3.0) * (1.0 - cover)))

    centers_geo = []
    for c in centers[:min(k, 200)]:
        lat, lon = h3_cell_to_center(c)
        centers_geo.append({"h3": c, "lat": float(lat), "lon": float(lon)})

    return jsonify({"cover": round(cover*100, 2), "wait_min": round(wait_min, 1), "centers": centers_geo})

# ======================
# Детали по H3 (общая карточка)
# ======================
@app.route("/api/hex_details")
def api_hex_details():
    cell = request.args.get("h3")
    if not cell:
        return jsonify({"ok": False, "error": "h3 required"}), 400

    d = demand_start[demand_start["h3"] == cell].copy()
    hours = list(range(24))
    demand_ts = [float(d[d["hour"] == h]["count"].sum()) for h in hours]

    be = safety_beacons(seg, res=9, profile="default", night_only=False)
    risk_row = be[be["h3"] == cell]
    risk = float(risk_row["risk_score"].iloc[0]) if not risk_row.empty else 0.0
    events = int(r["events"]) if (not risk_row.empty and "events" in (r := risk_row.iloc[0])) else 0

    top_to = []
    if od is not None and not od.empty:
        top = od[od["h3_from"] == cell].sort_values("count", ascending=False).head(5)
        for _, r in top.iterrows():
            top_to.append({"to": r["h3_to"], "count": int(r["count"])})

    sim_items = []
    try:
        all_ts = demand_start.pivot_table(index="h3", columns="hour", values="count", fill_value=0)
        if cell in all_ts.index:
            v = all_ts.loc[cell].to_numpy(dtype=float)
            v = v / (np.linalg.norm(v) + 1e-9)
            M = all_ts.to_numpy(dtype=float)
            M = M / (np.linalg.norm(M, axis=1, keepdims=True) + 1e-9)
            sim = M @ v
            arr = pd.DataFrame({"h3": all_ts.index, "sim": sim}).sort_values("sim", ascending=False)
            arr = arr[arr["h3"] != cell].head(5)
            sim_items = [{"h3": r["h3"], "sim": float(r["sim"])} for _, r in arr.iterrows()]
    except Exception:
        pass

    return jsonify({
        "ok": True,
        "hex": cell,
        "demand_ts": demand_ts,
        "risk": risk,
        "events": events,
        "top_to": top_to,
        "similar": sim_items
    })

# ======================
# Диагностический эндпоинт
# ======================
@app.route("/api/debug_hours")
def api_debug_hours():
    if demand_start is None or demand_start.empty:
        return jsonify({"hours": []})
    return jsonify({"hours": sorted(demand_start["hour"].unique().tolist())})

@app.route("/api/graph_debug")
def api_graph_debug():
    n = int(GRAPH_NODES.shape[0]) if GRAPH_NODES is not None else 0
    m = int(sum(len(v) for v in (GRAPH_ADJ or {}).values()))
    return jsonify({"nodes": n, "edges": m})

# =========
# Запуск
# =========
if __name__ == "__main__":
    import logging
    logging.basicConfig(level=logging.INFO, format="%(asctime)s | %(levelname)s | %(message)s")
    app.logger.setLevel(logging.INFO)
    app.run(host="0.0.0.0", port=7860, debug=True)
    