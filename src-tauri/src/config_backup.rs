//! WebDAV 备份只传可跨设备使用的设置（ADR-0263）。
use crate::config::Config;
use crate::hud::{HUD_WIDTH_MAX, HUD_WIDTH_MIN};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const FORMAT: &str = "StrongholdProtocolHud/v1";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Backup {
    format: String,
    pub saved_at: u64,
    pub settings: Settings,
}

/// 字段都必须存在。前端尚未设置的值显式写 null，避免残缺文件被当作默认配置。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub lineups: Value,
    pub lineup_score_mode: bool,
    pub chess_bonus: Value,
    pub live_width: Value,
    pub live_cards: Value,
    pub live_appearance: Value,
    pub record_output_total: bool,
    pub info_exit_confirm: bool,
}

impl Backup {
    pub fn capture(config: &Config) -> Self {
        Self {
            format: FORMAT.into(),
            saved_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            settings: Settings {
                lineups: config.lineups.clone(),
                lineup_score_mode: config.lineup_score_mode,
                chess_bonus: config.chess_bonus.clone(),
                live_width: config.live_width.clone(),
                live_cards: config.live_cards.clone(),
                live_appearance: config.live_appearance.clone(),
                record_output_total: config.record_output_total,
                info_exit_confirm: config.info_exit_confirm,
            },
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.format != FORMAT {
            return Err("备份格式或版本不支持".into());
        }
        // 预览以 JavaScript Date 显示毫秒时间戳。
        if !(1..=8_640_000_000_000_000).contains(&self.saved_at) {
            return Err("备份时间无效".into());
        }
        let s = &self.settings;
        if !s.lineups.is_null() {
            let list = s.lineups.as_array().ok_or("备份中的阵容列表无效")?;
            let mut ids = HashSet::new();
            // 评分按前端可精确表示的整数保存。
            let score = |v: &Value| v.as_i64().is_some_and(|n| n.unsigned_abs() < 1 << 53);
            for preset in list {
                let id = preset["id"].as_str().unwrap_or_default().trim();
                if id.is_empty()
                    || !ids.insert(id)
                    || !preset["name"].as_str().is_some_and(|n| !n.trim().is_empty())
                    || !matches!(preset["tier"].as_str(), Some("T0" | "T1" | "T2" | "T3"))
                    || preset.get("score").is_some_and(|v| !v.is_u64() || !score(v))
                    || preset
                        .get("penalties")
                        .is_some_and(|v| !v.as_object().is_some_and(|p| p.values().all(score)))
                {
                    return Err("备份中的阵容名称、编号或评分无效".into());
                }
                for key in [
                    "requiredBonds",
                    "requireBannedBonds",
                    "requireBannedChars",
                    "avoidBossIds",
                    "avoidEnemyTypes",
                    "bandIds",
                    "members",
                    "transitMembers",
                    "equipment",
                    "memberGroups",
                    "bondGroups",
                    "ceilingRules",
                ] {
                    let Some(items) = preset.get(key) else { continue };
                    if !items.as_array().is_some_and(|rows| {
                        rows.iter().all(|v| {
                            if v.get("penalty").is_some_and(|p| !score(p)) {
                                return false;
                            }
                            match key {
                                "members" | "transitMembers" => v["charId"].is_string(),
                                "equipment" => v["itemId"].is_string(),
                                "memberGroups" => v["members"].is_array(),
                                "bondGroups" => v["bondIds"].is_array(),
                                "ceilingRules" => v["id"].is_string(),
                                _ => v.is_string(),
                            }
                        })
                    }) {
                        return Err("备份中的阵容条件、干员或装备无效".into());
                    }
                }
            }
        }
        if !s.chess_bonus.is_null()
            && !s
                .chess_bonus
                .as_object()
                .is_some_and(|m| m.values().all(|tier| matches!(tier.as_u64(), Some(0..=3))))
        {
            return Err("备份中的棋子加成无效".into());
        }
        if !s.live_width.is_null()
            && !s
                .live_width
                .as_f64()
                .is_some_and(|w| (HUD_WIDTH_MIN..=HUD_WIDTH_MAX).contains(&w))
        {
            return Err("备份中的战斗窗宽度无效".into());
        }
        if !s.live_cards.is_null()
            && !s.live_cards.as_object().is_some_and(|cards| {
                cards.values().all(|card| {
                    card.as_object()
                        .is_some_and(|prefs| prefs.values().all(Value::is_boolean))
                })
            })
        {
            return Err("备份中的卡片设置无效".into());
        }
        if !s.live_appearance.is_null() {
            let color = |v: &Value| {
                v.as_str().is_some_and(|s| {
                    s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|c| c.is_ascii_hexdigit())
                })
            };
            let opacity = |v: &Value| v.as_f64().is_some_and(|a| (0.0..=1.0).contains(&a));
            if !s.live_appearance.as_object().is_some_and(|look| {
                look.iter().all(|(key, v)| match key.as_str() {
                    "fontScale" => v.as_object().is_some_and(|m| {
                        m.values()
                            .all(|f| f.as_f64().is_some_and(|n| (0.8..=2.0).contains(&n)))
                    }),
                    "textOpacity" => v.as_object().is_some_and(|m| m.values().all(opacity)),
                    "textColor" => v
                        .as_object()
                        .is_some_and(|m| m.values().all(|c| c.is_null() || color(c))),
                    "cardColor" => color(v),
                    "cardOpacity" => opacity(v),
                    "cardStyle" => matches!(v.as_str(), Some("filled" | "outline" | "bare")),
                    "bondGap" => matches!(v.as_u64(), Some(0..=20)),
                    _ => false,
                })
            }) {
                return Err("备份中的战斗窗外观无效".into());
            }
        }
        Ok(())
    }

    pub fn restore(&self, config: &mut Config, path: &Path) -> Result<(), String> {
        self.validate()?;
        let mut next = config.clone();
        let s = &self.settings;
        next.lineups = s.lineups.clone();
        next.lineup_score_mode = s.lineup_score_mode;
        next.chess_bonus = s.chess_bonus.clone();
        next.live_width = s.live_width.clone();
        next.live_cards = s.live_cards.clone();
        next.live_appearance = s.live_appearance.clone();
        next.record_output_total = s.record_output_total;
        next.info_exit_confirm = s.info_exit_confirm;

        // 先保留本地原件。两次都写完再在同一目录内替换，任一步失败都不切换内存配置。
        let before = path.with_file_name("config.before-webdav.json");
        let tmp = path.with_file_name("config.webdav.tmp");
        for (data, dest) in [(&*config, before.as_path()), (&next, path)] {
            let written = data.save(&tmp).and_then(|()| {
                std::fs::rename(&tmp, dest).map_err(|e| format!("保存本地配置失败（{e}）"))
            });
            if let Err(e) = written {
                let _ = std::fs::remove_file(&tmp);
                return Err(e);
            }
        }
        *config = next;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json, to_value};

    #[test]
    fn only_portable_settings_are_included_and_all_are_required() {
        let config = Config {
            hud_run: json!({"round": 7}),
            hotkeys: json!({"toggle": {"vk": 9}}),
            obs_enabled: true,
            ..Config::default()
        };
        let data = to_value(Backup::capture(&config)).unwrap();
        assert_eq!(
            data["settings"],
            json!({
                "lineups": null, "lineupScoreMode": false, "chessBonus": null, "liveWidth": null,
                "liveCards": null, "liveAppearance": null, "recordOutputTotal": false, "infoExitConfirm": true
            })
        );
        from_value::<Backup>(data.clone()).unwrap().validate().unwrap();
        assert!(from_value::<Backup>(json!({})).is_err());
        for field in data["settings"].as_object().unwrap().keys() {
            let mut incomplete = data.clone();
            incomplete["settings"].as_object_mut().unwrap().remove(field);
            assert!(from_value::<Backup>(incomplete).is_err(), "{field}");
        }
        let mut extra = data.clone();
        extra["settings"]["obsEnabled"] = json!(true);
        assert!(from_value::<Backup>(extra).is_err());
        let mut extra = data;
        extra["hudRun"] = json!({});
        assert!(from_value::<Backup>(extra).is_err());
    }

    #[test]
    fn corrupt_content_is_rejected_before_restoring() {
        let mut backup = Backup::capture(&Config::default());
        backup.saved_at = 0;
        assert!(backup.validate().is_err());
        backup.saved_at = 1000;
        backup.format = "other".into();
        assert!(backup.validate().is_err());
        let data = to_value(Backup::capture(&Config::default())).unwrap();
        for (key, bad) in [
            ("lineups", json!({})),
            ("lineups", json!([{}])),
            (
                "lineups",
                json!([{"id":"a", "name":"A", "tier":"T2", "members": [null]}]),
            ),
            (
                "lineups",
                json!([{"id":"a", "name":"A", "tier":"T2"}, {"id":"a", "name":"B", "tier":"T3"}]),
            ),
            ("chessBonus", json!({"char_1": 4})),
            ("liveWidth", json!(0)),
            ("liveCards", json!({"lineup":{"shopOverlay":"yes"}})),
            ("liveAppearance", json!({"textOpacity":{"title":-0.1}})),
        ] {
            let mut bad_data = data.clone();
            bad_data["settings"][key] = bad;
            assert!(
                from_value::<Backup>(bad_data).unwrap().validate().is_err(),
                "{key}"
            );
        }
    }

    #[test]
    fn restore_keeps_local_fields_and_preserves_original_on_failure() {
        let remote: Config = from_value(json!({
            "lineups":[{"id":"test","name":"阵容","tier":"T1","score":80,
                "penalties":{"avoidBossIds:b1":-5},"members":[{"charId":"char_1"}]}],
            "lineupScoreMode":true, "chessBonus":{"char_1":2}, "liveWidth":360,
            "liveCards":{"lineup":{"on":true,"shopOverlay":true}}, "liveAppearance":{"cardStyle":"bare"},
            "recordOutputTotal":true, "infoExitConfirm":false
        }))
        .unwrap();
        let saved = Backup::capture(&remote);
        let backup: Backup = serde_json::from_slice(&serde_json::to_vec(&saved).unwrap()).unwrap();
        let mut local: Config = from_value(json!({
            "hudRun":{"round":8},"hudPos":{"x":3,"y":4},"hotkeys":{"toggle":{"vk":42}},
            "obsEnabled":true,"obsPort":18080,"act3StageCalibrations":{"test":[]}
        }))
        .unwrap();
        let old = to_value(&local).unwrap();
        let dir =
            std::env::temp_dir().join(format!("sph-webdav-{}-{}", std::process::id(), backup.saved_at));
        let path = dir.join("config.json");
        let before = dir.join("config.before-webdav.json");
        local.save(&path).unwrap();
        let mut invalid = backup.clone();
        invalid.settings.lineups = json!([null]);
        assert!(invalid.restore(&mut local, &path).is_err());
        assert!(!before.exists());
        // 留存路径不可写，不能继续覆盖本机。
        std::fs::create_dir(&before).unwrap();
        assert!(backup.restore(&mut local, &path).is_err());
        assert_eq!(to_value(&local).unwrap(), old);
        assert_eq!(to_value(Config::load(&path)).unwrap(), old);
        std::fs::remove_dir(&before).unwrap();
        backup.restore(&mut local, &path).unwrap();
        assert_eq!(to_value(Config::load(&before)).unwrap(), old);
        assert_eq!(Backup::capture(&local).settings, saved.settings);
        let mut expected = old;
        for (key, value) in to_value(&saved.settings).unwrap().as_object().unwrap() {
            expected[key] = value.clone();
        }
        assert_eq!(to_value(&local).unwrap(), expected);
        assert_eq!(to_value(Config::load(&path)).unwrap(), expected);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
