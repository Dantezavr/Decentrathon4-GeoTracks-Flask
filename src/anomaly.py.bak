import pandas as pd
import numpy as np
from typing import Tuple, Dict
import h3

# ---------- H3 compatibility (v3/v4) ----------
def cell_from_latlon(lat: float, lon: float, res: int) -> str:
    # v3: h3.geo_to_h3, v4: h3.latlng_to_cell
    if hasattr(h3, "geo_to_h3"):
        return h3.geo_to_h3(lat, lon, res)
    return h3.latlng_to_cell(lat, lon, res)

def latlon_from_cell(cell: str):
    # v3: h3.h3_to_geo, v4: h3.cell_to_latlng
    if hasattr(h3, "h3_to_geo"):
        return h3.h3_to_geo(cell)
    return h3.cell_to_latlng(cell)
# ----------------------------------------------

def parse_trips(df: pd.DataFrame) -> pd.DataFrame:
    df = df.copy()
    df["start_time"] = pd.to_datetime(df["start_time"], errors="coerce", utc=True).dt.tz_convert(None)
    df["end_time"] = pd.to_datetime(df["end_time"], errors="coerce", utc=True).dt.tz_convert(None)
    df["hour"] = df["start_time"].dt.hour
    df["npts"] = df["polyline_lat"].str.split(";").apply(len)
    df["trip_minutes"] = (df["end_time"] - df["start_time"]).dt.total_seconds() / 60.0
    df["dist_km"] = haversine_series(df["start_lat"], df["start_lon"], df["end_lat"], df["end_lon"])
    df["avg_kmh"] = (df["dist_km"] / (df["trip_minutes"]/60.0)).replace([np.inf, -np.inf], np.nan)
    return df

def haversine_series(lat1, lon1, lat2, lon2):
    lat1, lon1, lat2, lon2 = map(np.radians, [lat1, lon1, lat2, lon2])
    dlon = lon2 - lon1
    dlat = lat2 - lat1
    a = np.sin(dlat/2.0)**2 + np.cos(lat1) * np.cos(lat2) * np.sin(dlon/2.0)**2
    c = 2 * np.arcsin(np.sqrt(a))
    km = 6371 * c
    return km

def attach_h3(df: pd.DataFrame, res: int = 8) -> pd.DataFrame:
    df = df.copy()
    df["h3_start"] = [cell_from_latlon(a,b,res) for a,b in zip(df["start_lat"], df["start_lon"])]
    df["h3_end"]   = [cell_from_latlon(a,b,res) for a,b in zip(df["end_lat"], df["end_lon"])]
    return df

def demand_by_hour(df: pd.DataFrame, use_end: bool=False) -> pd.DataFrame:
    key = "h3_end" if use_end else "h3_start"
    g = df.groupby([key, "hour"], as_index=False).size()
    g.rename(columns={"size":"count", key:"h3"}, inplace=True)
    return g

def od_matrix(df: pd.DataFrame) -> pd.DataFrame:
    g = df.groupby(["h3_start", "h3_end"], as_index=False).size().rename(columns={"size":"count"})
    g = g[g["h3_start"] != g["h3_end"]]
    return g

def expand_polyline(row) -> pd.DataFrame:
    lats = [float(x) for x in row["polyline_lat"].split(";")]
    lons = [float(x) for x in row["polyline_lon"].split(";")]
    ts0 = row["start_time"]
    ts1 = row["end_time"]
    if len(lats) != len(lons) or len(lats) < 2:
        return pd.DataFrame(columns=["trip_id","lat","lon","t"])
    tspan = (ts1 - ts0).total_seconds()
    ts = [ts0 + pd.Timedelta(seconds=tspan * i/(len(lats)-1)) for i in range(len(lats))]
    return pd.DataFrame({"trip_id": row["trip_id"], "lat": lats, "lon": lons, "t": ts})

def explode_all(df: pd.DataFrame) -> pd.DataFrame:
    parts = [expand_polyline(r) for _, r in df.iterrows()]
    if not parts: 
        return pd.DataFrame(columns=["trip_id","lat","lon","t"])
    pts = pd.concat(parts, ignore_index=True)
    return pts
