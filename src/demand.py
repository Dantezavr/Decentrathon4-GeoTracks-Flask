
import pandas as pd
import numpy as np

def hourly_forecast(demand_df: pd.DataFrame) -> pd.DataFrame:
    df = demand_df.copy()
    def smooth_counts(gr):
        arr = gr["count"].reindex(range(24), fill_value=0).values
        kernel = np.array([0.25, 0.5, 0.25])
        arr_pad = np.r_[arr[-1], arr, arr[0]]
        sm = np.convolve(arr_pad, kernel, mode="valid")
        return pd.Series(sm, index=range(24))
    smoothed = df.groupby("h3").apply(smooth_counts).stack().reset_index()
    smoothed.columns = ["h3", "hour", "smoothed_count"]
    return smoothed

def allocation_suggestion(forecast_df: pd.DataFrame, total_drivers: int = 100, hour: int = None) -> pd.DataFrame:
    f = forecast_df.copy()
    if hour is None:
        hour = int(pd.Timestamp.now().hour)
    cur = f[f["hour"] == hour].copy()
    s = cur["smoothed_count"].sum()
    if s <= 0:
        cur["assign_drivers"] = 0
    else:
        cur["assign_drivers"] = np.floor(total_drivers * (cur["smoothed_count"] / s)).astype(int)
    return cur.sort_values("assign_drivers", ascending=False)
