import pandas as pd
import numpy as np
from sklearn.ensemble import IsolationForest
import h3

# ---------- H3 compatibility (v3/v4) ----------
def cell_from_latlon(lat: float, lon: float, res: int) -> str:
    if hasattr(h3, "geo_to_h3"):
        return h3.geo_to_h3(lat, lon, res)
    return h3.latlng_to_cell(lat, lon, res)
# ----------------------------------------------

def segment_speed(pts: pd.DataFrame) -> pd.DataFrame:
    pts = pts.sort_values(["trip_id","t"]).reset_index(drop=True)
    pts["lat_next"] = pts.groupby("trip_id")["lat"].shift(-1)
    pts["lon_next"] = pts.groupby("trip_id")["lon"].shift(-1)
    pts["t_next"] = pts.groupby("trip_id")["t"].shift(-1)
    seg = pts.dropna(subset=["lat_next","lon_next","t_next"]).copy()
    R = 6371.0
    lat1 = np.radians(seg["lat"].values)
    lon1 = np.radians(seg["lon"].values)
    lat2 = np.radians(seg["lat_next"].values)
    lon2 = np.radians(seg["lon_next"].values)
    dlon = lon2 - lon1
    dlat = lat2 - lat1
    a = np.sin(dlat/2.0)**2 + np.cos(lat1)*np.cos(lat2)*np.sin(dlon/2.0)**2
    c = 2*np.arcsin(np.sqrt(a))
    dist_km = R*c
    dt_hours = (seg["t_next"] - seg["t"]).dt.total_seconds()/3600.0
    seg["kmh"] = dist_km / dt_hours.replace(0, np.nan)
    seg["kmh"] = seg["kmh"].clip(upper=150)
    seg["kmh_next"] = seg.groupby("trip_id")["kmh"].shift(-1)
    seg["delta_kmh"] = seg["kmh_next"] - seg["kmh"]
    seg["hard_brake"] = (seg["delta_kmh"] < -30).astype(int)
    return seg

def safety_beacons(seg: pd.DataFrame, res: int = 9, profile: str = "default", night_only: bool=False) -> pd.DataFrame:
    data = seg.copy()
    if night_only:
        hrs = data["t"].dt.hour
        data = data[(hrs >= 22) | (hrs <= 6)]
    data["h3"] = [cell_from_latlon(a,b,res) for a,b in zip(data["lat"], data["lon"])]
    g = data.groupby("h3").agg(
        hard_brakes=("hard_brake","sum"),
        samples=("hard_brake","size"),
        mean_speed=("kmh","mean")
    ).reset_index()
    g["risk_score"] = (g["hard_brakes"]/g["samples"]).fillna(0) * 0.7 + (1 - (g["mean_speed"].clip(0,60)/60.0))*0.3
    mult = 1.0
    if profile == "snow": mult = 1.15
    elif profile == "dust": mult = 1.08
    elif profile == "rain": mult = 1.12
    g["risk_score"] = (g["risk_score"] * mult).clip(0,1)
    return g.sort_values("risk_score", ascending=False)

def route_outlier_scores(df: pd.DataFrame) -> pd.DataFrame:
    feats = df[["dist_km","trip_minutes","avg_kmh"]].replace([np.inf,-np.inf], np.nan).fillna(0.0)
    model = IsolationForest(contamination=0.07, random_state=42)
    model.fit(feats)
    scores = -model.decision_function(feats)
    out = df[["trip_id"]].copy()
    out["anomaly_score"] = (scores - scores.min())/(scores.max()-scores.min() + 1e-9)
    return out.sort_values("anomaly_score", ascending=False)
