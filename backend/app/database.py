import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Iterator

from .config import DB_PATH


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False)


def loads(value: str | None, default: Any = None) -> Any:
    if not value:
        return default
    try:
        return json.loads(value)
    except Exception:
        return default


def get_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH), timeout=30.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=30000;")
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    return conn


@contextmanager
def db_session() -> Iterator[sqlite3.Connection]:
    conn = get_connection()
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db() -> None:
    with db_session() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                region TEXT NOT NULL DEFAULT '国内',
                style_type TEXT NOT NULL DEFAULT '漫剧',
                style_name TEXT NOT NULL DEFAULT '2D国风半厚涂',
                style_prompt TEXT NOT NULL DEFAULT '2D国风半厚涂漫剧风格，电影级光影，精致五官，线条利落，色彩层次丰富',
                video_ratio TEXT NOT NULL DEFAULT '9:16',
                scene_ratio TEXT NOT NULL DEFAULT '16:9',
                image_resolution TEXT NOT NULL DEFAULT '2K',
                video_resolution TEXT NOT NULL DEFAULT '720P',
                optimize_script_format INTEGER NOT NULL DEFAULT 1,
                summary_json TEXT NOT NULL DEFAULT '{}',
                storyboard_rules TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS episodes (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                episode_number INTEGER NOT NULL,
                title TEXT NOT NULL,
                script_content TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'draft',
                deleted_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS assets (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                category TEXT NOT NULL,
                parent_id TEXT,
                name TEXT NOT NULL,
                role_type TEXT,
                description TEXT NOT NULL DEFAULT '',
                prompt TEXT NOT NULL DEFAULT '',
                episode_tags_json TEXT NOT NULL DEFAULT '[]',
                image_url TEXT,
                image_path TEXT,
                reference_images_json TEXT NOT NULL DEFAULT '[]',
                voice_config_json TEXT NOT NULL DEFAULT '{}',
                status TEXT NOT NULL DEFAULT 'pending',
                extra_json TEXT NOT NULL DEFAULT '{}',
                deleted_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS asset_versions (
                id TEXT PRIMARY KEY,
                asset_id TEXT NOT NULL,
                version_number INTEGER NOT NULL,
                label TEXT NOT NULL,
                image_url TEXT NOT NULL,
                image_path TEXT NOT NULL,
                prompt TEXT NOT NULL DEFAULT '',
                model_id TEXT,
                resolution TEXT DEFAULT '2K',
                quality TEXT DEFAULT '标准画质',
                is_selected INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS shots (
                id TEXT PRIMARY KEY,
                episode_id TEXT NOT NULL,
                project_id TEXT NOT NULL,
                order_index INTEGER NOT NULL,
                scene_code TEXT NOT NULL DEFAULT '1-1',
                scene_title TEXT NOT NULL DEFAULT '1-1 默认场景 日 内',
                prompt TEXT NOT NULL DEFAULT '',
                bound_assets_json TEXT NOT NULL DEFAULT '[]',
                generation_mode TEXT NOT NULL DEFAULT 'multi_ref',
                first_frame_url TEXT,
                first_frame_path TEXT,
                last_frame_url TEXT,
                last_frame_path TEXT,
                staging_image_url TEXT,
                staging_config_json TEXT NOT NULL DEFAULT '{}',
                video_model_id TEXT,
                image_model_id TEXT,
                resolution TEXT NOT NULL DEFAULT '720P',
                duration INTEGER NOT NULL DEFAULT 5,
                video_url TEXT,
                video_path TEXT,
                audio_url TEXT,
                audio_path TEXT,
                status TEXT NOT NULL DEFAULT 'pending',
                deleted_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE,
                FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS shot_versions (
                id TEXT PRIMARY KEY,
                shot_id TEXT NOT NULL,
                version_number INTEGER NOT NULL,
                kind TEXT NOT NULL DEFAULT 'video',
                label TEXT NOT NULL,
                media_url TEXT NOT NULL,
                media_path TEXT NOT NULL,
                prompt TEXT NOT NULL DEFAULT '',
                model_id TEXT,
                resolution TEXT DEFAULT '720P',
                duration INTEGER DEFAULT 5,
                is_selected INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                FOREIGN KEY (shot_id) REFERENCES shots(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS model_providers (
                id TEXT PRIMARY KEY,
                capability TEXT NOT NULL,
                name TEXT NOT NULL,
                protocol TEXT NOT NULL DEFAULT 'mock',
                base_url TEXT NOT NULL DEFAULT '',
                api_key TEXT NOT NULL DEFAULT '',
                model_name TEXT NOT NULL DEFAULT '',
                is_enabled INTEGER NOT NULL DEFAULT 1,
                is_default INTEGER NOT NULL DEFAULT 0,
                cost_label TEXT NOT NULL DEFAULT '免费模拟',
                config_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS tasks (
                id TEXT PRIMARY KEY,
                project_id TEXT,
                episode_id TEXT,
                target_type TEXT NOT NULL,
                target_id TEXT,
                task_type TEXT NOT NULL,
                title TEXT NOT NULL,
                provider_id TEXT,
                status TEXT NOT NULL DEFAULT 'queued',
                progress INTEGER NOT NULL DEFAULT 0,
                payload_json TEXT NOT NULL DEFAULT '{}',
                result_json TEXT NOT NULL DEFAULT '{}',
                error_message TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS scheduled_video_jobs (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                episode_id TEXT NOT NULL,
                scope TEXT NOT NULL DEFAULT 'shot',
                shot_ids_json TEXT NOT NULL DEFAULT '[]',
                provider_id TEXT,
                model_name TEXT,
                resolution TEXT,
                interval_sec INTEGER NOT NULL DEFAULT 0,
                excluded_voice_ids_json TEXT NOT NULL DEFAULT '[]',
                scheduled_label TEXT NOT NULL,
                scheduled_ts REAL NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL,
                triggered_at TEXT
            );

            CREATE TABLE IF NOT EXISTS canvases (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                scope TEXT NOT NULL DEFAULT 'global',
                project_id TEXT,
                episode_id TEXT,
                viewport_json TEXT NOT NULL DEFAULT '{"x":0,"y":0,"zoom":1}',
                nodes_json TEXT NOT NULL DEFAULT '[]',
                edges_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                deleted_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_canvases_scope ON canvases(scope, project_id, episode_id);

            CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY,
                value_json TEXT NOT NULL DEFAULT '{}',
                updated_at TEXT NOT NULL
            );
            """
        )
        # Lightweight forward-compatible column migrations for existing studio.db
        proj_cols = {r["name"] for r in conn.execute("PRAGMA table_info(projects)").fetchall()}
        if "storyboard_rules" not in proj_cols:
            conn.execute("ALTER TABLE projects ADD COLUMN storyboard_rules TEXT NOT NULL DEFAULT ''")
        asset_cols = {r["name"] for r in conn.execute("PRAGMA table_info(assets)").fetchall()}
        if "deleted_at" not in asset_cols:
            conn.execute("ALTER TABLE assets ADD COLUMN deleted_at TEXT")
