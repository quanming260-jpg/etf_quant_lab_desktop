// 窗口尺寸/位置记忆与可见范围夹取（逻辑像素）。
// 默认 1440×900，按可用屏幕自动缩小；最小 1100×720（屏幕更小时按屏幕约束放宽）；
// 换屏/移除显示器后自动回到主屏可见范围。
use std::path::Path;

use serde::{Deserialize, Serialize};

pub const DEFAULT_W: f64 = 1440.0;
pub const DEFAULT_H: f64 = 900.0;
pub const MIN_W: f64 = 1100.0;
pub const MIN_H: f64 = 720.0;
const MARGIN_W: f64 = 32.0;
const MARGIN_H: f64 = 80.0;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WindowState {
    pub width: f64,
    pub height: f64,
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MonitorRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl MonitorRect {
    fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x < self.x + self.w && y >= self.y && y < self.y + self.h
    }
}

fn fit_size(desired_w: f64, desired_h: f64, mon: &MonitorRect) -> (f64, f64) {
    let max_w = if mon.w.is_finite() { (mon.w - MARGIN_W).max(640.0) } else { DEFAULT_W };
    let max_h = if mon.h.is_finite() { (mon.h - MARGIN_H).max(480.0) } else { DEFAULT_H };
    let min_w = MIN_W.min(max_w);
    let min_h = MIN_H.min(max_h);
    let w = if desired_w.is_finite() { desired_w.clamp(min_w, max_w) } else { DEFAULT_W.min(max_w) };
    let h = if desired_h.is_finite() { desired_h.clamp(min_h, max_h) } else { DEFAULT_H.min(max_h) };
    (w, h)
}

/// 计算最终窗口状态：优先恢复并夹到对应屏幕；屏幕不可用/无保存时在主屏居中。
pub fn resolve(saved: Option<&WindowState>, monitors: &[MonitorRect], primary: &MonitorRect) -> WindowState {
    if let Some(s) = saved {
        let cx = s.x + s.width / 2.0;
        let cy = s.y + s.height / 2.0;
        // 保存位置中心落在某块屏幕内 → 在该屏幕内恢复并夹取；否则视为换屏，回主屏居中
        if let Some(mon) = monitors.iter().find(|m| m.contains(cx, cy)) {
            let (w, h) = fit_size(s.width, s.height, mon);
            let min_x = mon.x;
            let max_x = (mon.x + mon.w - w).max(mon.x);
            let min_y = mon.y;
            let max_y = (mon.y + mon.h - h).max(mon.y);
            return WindowState {
                width: w,
                height: h,
                x: if s.x.is_finite() { s.x.clamp(min_x, max_x) } else { min_x },
                y: if s.y.is_finite() { s.y.clamp(min_y, max_y) } else { min_y },
            };
        }
    }
    let (w, h) = fit_size(DEFAULT_W, DEFAULT_H, primary);
    WindowState {
        width: w,
        height: h,
        x: primary.x + ((primary.w - w) / 2.0).max(0.0),
        y: primary.y + ((primary.h - h) / 2.0).max(0.0),
    }
}

pub fn load(config_dir: &Path) -> Option<WindowState> {
    let text = std::fs::read_to_string(config_dir.join("window_state.json")).ok()?;
    let st: WindowState = serde_json::from_str(&text).ok()?;
    if st.width.is_finite() && st.height.is_finite() && st.x.is_finite() && st.y.is_finite() {
        Some(st)
    } else {
        None
    }
}

pub fn save(config_dir: &Path, st: &WindowState) -> Option<()> {
    std::fs::create_dir_all(config_dir).ok()?;
    let text = serde_json::to_string_pretty(st).ok()?;
    let tmp = config_dir.join("window_state.json.tmp");
    std::fs::write(&tmp, text).ok()?;
    std::fs::rename(&tmp, config_dir.join("window_state.json")).ok()?;
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mon(x: f64, y: f64, w: f64, h: f64) -> MonitorRect {
        MonitorRect { x, y, w, h }
    }

    #[test]
    fn default_centered_1440x900() {
        let m = mon(0.0, 0.0, 1920.0, 1080.0);
        let r = resolve(None, std::slice::from_ref(&m), &m);
        assert_eq!((r.width, r.height), (1440.0, 900.0));
        assert_eq!((r.x, r.y), (240.0, 90.0));
    }

    #[test]
    fn shrinks_to_small_screen() {
        let m = mon(0.0, 0.0, 1280.0, 800.0);
        let r = resolve(None, std::slice::from_ref(&m), &m);
        // 可用高度 800-80=720，宽度 1280-32=1248
        assert_eq!((r.width, r.height), (1248.0, 720.0));
        assert_eq!((r.x, r.y), (16.0, 40.0));
    }

    #[test]
    fn clamps_oversized_and_offscreen_on_same_monitor() {
        let m = mon(0.0, 0.0, 1920.0, 1080.0);
        // 中心 (960, 540) 仍在屏内，但尺寸 3000×2000 过大 → 缩到可用范围并夹回可见区
        let saved = WindowState { width: 3000.0, height: 2000.0, x: -540.0, y: -460.0 };
        let r = resolve(Some(&saved), std::slice::from_ref(&m), &m);
        assert_eq!((r.width, r.height), (1888.0, 1000.0));
        assert_eq!((r.x, r.y), (0.0, 0.0));
    }

    #[test]
    fn far_offscreen_falls_back_to_primary_centered() {
        let m = mon(0.0, 0.0, 1920.0, 1080.0);
        let saved = WindowState { width: 3000.0, height: 2000.0, x: 500.0, y: 300.0 };
        let r = resolve(Some(&saved), std::slice::from_ref(&m), &m);
        // 中心 (2000, 1300) 超出屏幕 → 视为换屏，回主屏居中 1440×900
        assert_eq!((r.width, r.height), (1440.0, 900.0));
        assert_eq!((r.x, r.y), (240.0, 90.0));
    }

    #[test]
    fn saved_position_partially_offscreen_is_clamped() {
        let m = mon(0.0, 0.0, 1920.0, 1080.0);
        // 中心 (520, 550) 仍在屏内，但左侧 -200 出界 → 夹到 x=0
        let saved = WindowState { width: 1440.0, height: 900.0, x: -200.0, y: 100.0 };
        let r = resolve(Some(&saved), std::slice::from_ref(&m), &m);
        assert_eq!((r.x, r.y), (0.0, 100.0));
        assert_eq!((r.width, r.height), (1440.0, 900.0));
    }

    #[test]
    fn moves_to_primary_when_saved_monitor_removed() {
        let primary = mon(0.0, 0.0, 1728.0, 1117.0);
        let saved = WindowState { width: 1440.0, height: 900.0, x: 3000.0, y: 200.0 };
        let r = resolve(Some(&saved), std::slice::from_ref(&primary), &primary);
        assert_eq!((r.width, r.height), (1440.0, 900.0));
        assert_eq!(r.x, 144.0);
        assert_eq!(r.y, 108.5);
        assert!(primary.contains(r.x + r.width / 2.0, r.y + r.height / 2.0));
    }

    #[test]
    fn restores_on_second_monitor() {
        let m1 = mon(0.0, 0.0, 1920.0, 1080.0);
        let m2 = mon(1920.0, 0.0, 1440.0, 900.0);
        let saved = WindowState { width: 1300.0, height: 800.0, x: 2000.0, y: 40.0 };
        let r = resolve(Some(&saved), &[m1.clone(), m2.clone()], &m1);
        assert_eq!((r.x, r.y), (2000.0, 40.0));
        assert_eq!((r.width, r.height), (1300.0, 800.0));
    }

    #[test]
    fn save_and_load_roundtrip() {
        let dir = std::env::temp_dir().join(format!("eql_ws_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let st = WindowState { width: 1200.0, height: 760.0, x: 12.0, y: 34.0 };
        assert!(save(&dir, &st).is_some());
        let got = load(&dir).expect("state");
        assert_eq!((got.width, got.height, got.x, got.y), (1200.0, 760.0, 12.0, 34.0));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
