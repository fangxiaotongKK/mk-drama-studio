"""
首次启动种子数据初始化：
1. 预置 5 大能力多模型渠道池（Mock 模拟模型开箱可用 + 常见低价第三方 API 占位配置供随时填 Key 启用）
2. 预置 1 套完整的 2 集 AI 漫剧示例项目《星渊女仆》，包含剧本、摘要、角色(含子形象+音色)、场景(含子视角)、
   道具、第 1 集与第 2 集分镜提示词、首尾帧及真实可播放的本地演示视频，启动即可体验全流程。
"""

from pathlib import Path

from ..adapters.mock_media import render_mock_audio, render_mock_image, render_mock_video
from ..config import get_project_dir, to_media_url
from ..database import db_session, dumps, now_iso


def seed_initial_data() -> None:
    with db_session() as conn:
        # Remove deprecated enhance/tts/llm capabilities & redundant mock providers
        conn.execute("DELETE FROM model_providers WHERE capability IN ('enhance', 'tts', 'llm') OR protocol = 'mock'")
        # Recover any orphaned generating statuses left over from interrupted/failed runs
        conn.execute("UPDATE assets SET status = CASE WHEN image_url IS NOT NULL AND image_url != '' THEN 'ready' ELSE 'pending' END WHERE status = 'generating'")
        conn.execute("UPDATE shots SET status = CASE WHEN video_url IS NOT NULL AND video_url != '' THEN 'ready' ELSE 'pending' END WHERE status = 'generating'")

        _ensure_real_api_providers(conn)


def _ensure_real_api_providers(conn) -> None:
    ts = now_iso()
    defaults = [
        # 1. Image (Dingdang + ZZAI + Manju Free real API slots — keys left empty for clean sharing)
        (
            "prov_img_dingdang",
            "image",
            "叮当共振 · 生图 API (api.lk888.ai)",
            "dingdang_image",
            "https://api.lk888.ai",
            "",
            "tt-image-2.5",
            1,
            1,
            "叮当实时定价",
            dumps({"resolutions": ["1K", "2K", "4K"]}),
        ),
        (
            "prov_img_wlzai",
            "image",
            "微粒子AI · 生图 API (wlzai.top)",
            "wlzai_image",
            "https://wlzai.top/v1",
            "",
            "WLZ-Lite",
            1,
            0,
            "微粒子AI 实时定价",
            dumps({"resolutions": ["1K", "2K", "4K"]}),
        ),
        (
            "prov_img_dp_banana",
            "image",
            "大朋友AI · Banana 2/2.1/Pro (api.dapengyouai.me)",
            "dapengyou_banana",
            "https://api.dapengyouai.me",
            "",
            "gemini-nano-banana-2.1",
            1,
            0,
            "大朋友AI 实时定价 ($0.05~$0.07/张)",
            dumps({"resolutions": ["1K", "2K", "4K"], "channel": "banana"}),
        ),
        (
            "prov_img_dp_banana3",
            "image",
            "大朋友AI · Banana 3 按次 (api.dapengyouai.me)",
            "dapengyou_banana3",
            "https://api.dapengyouai.me",
            "",
            "gemini-nano-banana-3",
            1,
            0,
            "大朋友AI 实时定价 ($0.10/张)",
            dumps({"resolutions": ["1K", "2K", "4K", "8K"], "channel": "banana3"}),
        ),
        (
            "prov_img_dp_image",
            "image",
            "大朋友AI · 普通 Image 4K (api.dapengyouai.me)",
            "dapengyou_image",
            "https://api.dapengyouai.me",
            "",
            "gpt-image-2.6",
            1,
            0,
            "大朋友AI 实时定价 ($0.003/张)",
            dumps({"resolutions": ["1K", "2K", "4K"], "channel": "image"}),
        ),
        (
            "prov_img_dp_native",
            "image",
            "大朋友AI · 原生 Image 2.5/6 (api.dapengyouai.me)",
            "dapengyou_native",
            "https://api.dapengyouai.me",
            "",
            "gpt-image-2.6-flare",
            1,
            0,
            "大朋友AI 实时定价 ($0.17~$0.40/张)",
            dumps({"resolutions": ["1K", "2K", "4K"], "channel": "native"}),
        ),
        (
            "prov_img_aicreate",
            "image",
            "aicreate · 生图 API (aicreate.site:9000)",
            "aicreate_image",
            "https://aicreate.site:9000",
            "",
            "seedream-5.5",
            1,
            0,
            "aicreate 实时积分定价",
            dumps({"resolutions": ["1K", "1.5K", "2K", "4K"]}),
        ),
        (
            "prov_img_zzai",
            "image",
            "ZZAI 生图 API (api.seedance.nz)",
            "zzai_image",
            "https://api.seedance.nz",
            "",
            "zhenzhen-image-g-v2.5-lowprice",
            1,
            0,
            "ZZAI 按张计费",
            dumps({"resolutions": ["1K", "2K", "4K"]}),
        ),
        (
            "prov_img_manju",
            "image",
            "manju.my · gpt-image-2.6 (免费)",
            "manju_image",
            "https://manju.my",
            "",
            "gpt-image-2.6",
            1,
            0,
            "免费 ($0/次)",
            dumps({"resolutions": ["高清"]}),
        ),
        # 3. Video (Dingdang + OnionCreate + Manju real API slots)
        (
            "prov_vid_dingdang",
            "video",
            "叮当共振 · 全能参考视频 API (api.lk888.ai)",
            "dingdang_video",
            "https://api.lk888.ai",
            "",
            "seedance-2.5-anmiao-quannengcankao",
            1,
            1,
            "叮当实时定价",
            dumps({
                "resolutions": ["480P", "720P", "1080P"],
                "durations": list(range(4, 31)),
                "reference_mode": "multi_ref",
            }),
        ),
        (
            "prov_vid_onion",
            "video",
            "洋葱创作 · 全能参考视频 API",
            "onion_create",
            "https://ai.onioncreate.xyz",
            "",
            "seedance-2.0",
            1,
            0,
            "洋葱创作积分",
            dumps({
                "resolutions": ["480P", "720P", "1080P"],
                "durations": [4, 5, 8, 10, 15],
                "reference_mode": "multi_ref",
            }),
        ),
        (
            "prov_vid_manju",
            "video",
            "manju.my · 全能参考视频 API (Seedance / HappyWan)",
            "manju_video",
            "https://manju.my",
            "",
            "seedance-2.5",
            1,
            0,
            "$0.8~$5/个视频",
            dumps({
                "resolutions": ["480P", "720P", "1080P"],
                "durations": list(range(4, 31)),
                "reference_mode": "multi_ref",
            }),
        ),
    ]
    # Remove old placeholder custom rows if superseded
    conn.execute("DELETE FROM model_providers WHERE id IN ('prov_vid_custom', 'prov_img_custom')")
    for item in defaults:
        exists = conn.execute(
            "SELECT 1 FROM model_providers WHERE id = ? OR (capability = ? AND protocol = ?)",
            (item[0], item[1], item[3]),
        ).fetchone()
        if not exists:
            conn.execute(
                """
                INSERT INTO model_providers (id, capability, name, protocol, base_url, api_key, model_name,
                                             is_enabled, is_default, cost_label, config_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (*item, ts, ts),
            )


def _seed_providers(conn) -> None:
    ts = now_iso()
    providers = [
        # 1. LLM
        (
            "prov_llm_mock",
            "llm",
            "Mock 剧本解析引擎 (内置模拟)",
            "mock",
            "",
            "",
            "mock-drama-llm",
            1,
            1,
            "免费模拟",
            dumps({"temperature": 0.7, "note": "无需 Key，立刻走通剧本优化/摘要/提取资产/拆镜"}),
        ),
        (
            "prov_llm_openai",
            "llm",
            "DeepSeek / OpenAI 兼容通道 (待填 Key)",
            "openai_compatible",
            "https://api.deepseek.com/v1",
            "",
            "deepseek-chat",
            1,
            0,
            "约 ¥0.002/千Token",
            dumps({"temperature": 0.7, "note": "支持 DeepSeek、通义千问、豆包及各类 OpenAI 兼容中转站"}),
        ),
        # 2. Image
        (
            "prov_img_mock_fast",
            "image",
            "Mock 漫剧生图 Fast (抽卡模拟)",
            "mock",
            "",
            "",
            "mock-image-fast",
            1,
            1,
            "免费模拟",
            dumps({"resolutions": ["1K", "2K", "4K"], "qualities": ["低画质", "标准画质", "高清画质"]}),
        ),
        (
            "prov_img_mock_pro",
            "image",
            "Mock 漫剧生图 Pro (精修模拟)",
            "mock",
            "",
            "",
            "mock-image-pro",
            1,
            0,
            "免费模拟",
            dumps({"resolutions": ["2K", "4K"], "qualities": ["标准画质", "高清画质"]}),
        ),
        (
            "prov_img_custom",
            "image",
            "自定义便宜生图 API (OpenAI 兼容)",
            "openai_image_compatible",
            "https://your-cheap-api.example.com/v1",
            "",
            "seedream-3.0",
            1,
            0,
            "约 ¥0.04/张",
            dumps({"resolutions": ["1K", "2K", "4K"], "default_size": "1024x1024"}),
        ),
        # 3. Video
        (
            "prov_vid_mock_draft",
            "video",
            "Mock 视频样片 480P (低成本抽卡模拟)",
            "mock",
            "",
            "",
            "mock-video-draft",
            1,
            1,
            "免费模拟",
            dumps({"resolutions": ["480P", "720P"], "durations": [4, 5, 8, 10, 15], "modes": ["multi_ref", "first_last_frame"]}),
        ),
        (
            "prov_vid_mock_pro",
            "video",
            "Mock 漫剧正片 1080P (定稿模拟)",
            "mock",
            "",
            "",
            "mock-video-pro",
            1,
            0,
            "免费模拟",
            dumps({"resolutions": ["720P", "1080P", "2K"], "durations": [5, 8, 10, 15, 20, 30], "modes": ["multi_ref", "first_last_frame"]}),
        ),
        (
            "prov_vid_custom",
            "video",
            "便宜图生视频渠道 (待接 API 文档)",
            "custom_async_http",
            "https://your-video-api.example.com/v1",
            "",
            "kling-v2-std",
            1,
            0,
            "约 ¥0.3/5秒",
            dumps({"resolutions": ["480P", "720P", "1080P"], "durations": [5, 10], "modes": ["first_last_frame", "multi_ref"]}),
        ),
        # 4. TTS
        (
            "prov_tts_mock",
            "tts",
            "Mock 角色音色引擎 (内置试听)",
            "mock",
            "",
            "",
            "mock-tts-v1",
            1,
            1,
            "免费模拟",
            dumps({"supports_clone": True}),
        ),
        (
            "prov_tts_custom",
            "tts",
            "自定义音色克隆 / TTS API (待接入)",
            "custom_http",
            "https://your-tts-api.example.com/v1",
            "",
            "fish-speech-v1",
            1,
            0,
            "约 ¥0.01/句",
            dumps({"supports_clone": True}),
        ),
    ]
    conn.executemany(
        """
        INSERT INTO model_providers (id, capability, name, protocol, base_url, api_key, model_name,
                                     is_enabled, is_default, cost_label, config_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        [(*p, ts, ts) for p in providers],
    )


def _seed_demo_project(conn) -> None:
    ts = now_iso()
    pid = "proj_demo_maid"
    pdir = get_project_dir(pid)

    summary = {
        "synopsis": "表面温顺的庄园女仆林晚，实为潜伏在黑曜家族寻找失踪兄长线索的王牌特工。暴雨夜的一场暗杀让她与冷峻掌权人顾沉正面对峙，双方在试探与生死掩护中逐步揭开十年前的真相。",
        "genre": "都市悬疑 · 逆袭漫剧",
        "tone": "高燃反转 · 暗黑华丽",
        "era": "现代架空 · 海岸复古庄园",
        "total_episodes": 2,
        "estimated_duration": "每集约 1.5 - 2 分钟",
        "main_characters": [
            {"name": "林晚", "alias": "编号07 / 庄园女仆", "desire": "查清兄长失踪真相并全身而退", "arc": "从隐忍潜伏到亮出底牌掌控局势"},
            {"name": "顾沉", "alias": "黑曜家族继承人", "desire": "肃清家族内鬼并夺回星渊密钥", "arc": "从冷血猜忌到与林晚并肩破局"},
            {"name": "维克多", "alias": "家族二叔 / 幕后黑手", "desire": "截获星渊怀表掌控海外航线", "arc": "步步紧逼最终反被设局反杀"},
        ],
        "relationships": [
            "林晚 ↔ 顾沉：主仆伪装下的极限拉扯，互为刀锋也是彼此唯一后背",
            "顾沉 ↔ 维克多：表面叔侄礼让，实则家族权力的生死死敌",
        ],
    }

    conn.execute(
        """
        INSERT INTO projects (id, name, region, style_type, style_name, style_prompt, video_ratio, scene_ratio,
                              image_resolution, video_resolution, optimize_script_format, summary_json, created_at, updated_at)
        VALUES (?, ?, '国内', '漫剧', '2D国风半厚涂', ?, '9:16', '16:9', '2K', '720P', 1, ?, ?, ?)
        """,
        (
            pid,
            "星渊女仆（漫剧全流程演示）",
            "2D韩漫半厚涂漫剧风格，电影级冷暖对比光影，精致五官，高对比暗黑华丽质感，线条利落",
            dumps(summary),
            ts,
            ts,
        ),
    )

    ep1_script = """【场次 1-1】北美海岸悬崖庄园·雨夜露台  夜  外
人物：林晚、顾沉
△ 暴雨倾盆，海浪拍打黑色礁石。林晚身着剪裁利落的黑白色女仆装，端着银质托盘站在走廊阴影里，指尖却悄然扣住盘底一枚微型蓝光芯片。
△ 顾沉背对海风立在栏杆前，西装外套沾着雨珠，低声冷笑。
顾沉：把托盘放下，还有——把你袖口里的钛合金短刃也交出来。
△ 闪电划过天际，林晚微微抬眸，眼底没有半分慌乱，反手将托盘抛向半空，借闪电掩护瞬间旋身逼近。
林晚：少爷，比起我的刀，你更该担心三秒后从钟楼射来的狙击弹。

【场次 1-2】庄园复古大厅·水晶吊灯下  夜  内
人物：林晚、顾沉、维克多
△ 一声玻璃脆响，子弹擦着顾沉肩侧击碎身后的油画。林晚一把拽住顾沉领带将他拉入大理石柱后。
△ 大厅二楼阴影中，维克多晃动红酒杯，嘴角浮起森冷笑意。
维克多：真可惜，看来我那位好侄子身边，藏了只牙尖嘴利的野猫。"""

    ep2_script = """【场次 2-1】庄园地下秘密档案室  夜  内
人物：林晚、顾沉
△ 昏暗的冷蓝全息投影照亮整排加密卷宗。林晚把黄铜加密怀表按在读卡槽上，表盖弹开，浮现出十年前的航线坐标。
顾沉：你早就知道怀表在我书房暗格里。
林晚：我也知道，当年救下你的人，是我哥哥。
△ 警报红光骤然闪烁，铁门外传来密集的脚步声，顾沉拔枪上膛，与林晚背靠背站定。"""

    conn.execute(
        "INSERT INTO episodes (id, project_id, episode_number, title, script_content, status, created_at, updated_at) VALUES (?, ?, 1, '第1集 雨夜亮刃', ?, 'ready', ?, ?)",
        ("ep_demo_1", pid, ep1_script, ts, ts),
    )
    conn.execute(
        "INSERT INTO episodes (id, project_id, episode_number, title, script_content, status, created_at, updated_at) VALUES (?, ?, 2, '第2集 怀表密档', ?, 'draft', ?, ?)",
        ("ep_demo_2", pid, ep2_script, ts, ts),
    )

    # Seed Assets (Characters with sub-variants + voice, Scenes with sub-angle, Props)
    def add_asset(
        aid: str,
        category: str,
        parent_id: str | None,
        name: str,
        role_type: str | None,
        desc: str,
        prompt: str,
        ep_tags: list[int],
        with_image: bool = True,
        voice_desc: str = "",
    ):
        img_url, img_path = None, None
        status = "pending"
        if with_image:
            out_p = pdir / "assets" / f"{aid}_v1.png"
            render_mock_image(
                out_p,
                title=name,
                subtitle=desc,
                category=category,
                ratio="16:9" if category == "scene" else "9:16",
                badge=f"DEMO · {category.upper()}",
                seed_extra=aid,
            )
            img_url = to_media_url(out_p)
            img_path = str(out_p)
            status = "ready"

        voice_cfg = {}
        if category == "character" and voice_desc:
            aud_p = pdir / "audio" / f"{aid}_voice.wav"
            render_mock_audio(aud_p, f"{name}-{voice_desc}")
            voice_cfg = {
                "name": f"{name}·定制声线",
                "mode": "ai",
                "description": voice_desc,
                "sample_audio_url": to_media_url(aud_p),
                "sample_audio_path": str(aud_p),
                "sync_all_variants": True,
            }

        conn.execute(
            """
            INSERT INTO assets (id, project_id, category, parent_id, name, role_type, description, prompt,
                                episode_tags_json, image_url, image_path, voice_config_json, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (aid, pid, category, parent_id, name, role_type, desc, prompt, dumps(ep_tags), img_url, img_path, dumps(voice_cfg), status, ts, ts),
        )
        if with_image and img_url and img_path:
            conn.execute(
                """
                INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                            model_id, resolution, quality, is_selected, created_at)
                VALUES (?, ?, 1, 'V001-初始定妆', ?, ?, ?, 'prov_img_mock_fast', '2K', '标准画质', 1, ?)
                """,
                (f"av_{aid}_1", aid, img_url, img_path, prompt, ts),
            )
        return img_url, img_path

    lin_url, _ = add_asset(
        "ast_linwan",
        "character",
        None,
        "林晚",
        "主角",
        "22岁女特工，黑长直发配冷冽琥珀瞳，身着黑白利落修身女仆装，腰间暗藏战术绑带",
        "林晚四视图定妆设定图（正面、侧面、背面、面部特写），2D半厚涂韩漫风格，冷冽琥珀眼瞳，黑白色精剪复古女仆装",
        [1, 2],
        True,
        "清冷御姐音，语速沉稳带一丝锋芒，情绪克制",
    )
    add_asset(
        "ast_linwan_battle",
        "character",
        "ast_linwan",
        "林晚 · 雨夜战损",
        "主角",
        "裙摆微湿带雨珠，手持银白钛合金短刃，发丝凌乱眼神锐利",
        "林晚子形象，雨夜战斗状态，湿发凌乱，手持冷光短刃，女仆装微损，电影级冷蓝逆光",
        [1],
        True,
        "清冷御姐音，语速沉稳带一丝锋芒，情绪克制",
    )
    gu_url, _ = add_asset(
        "ast_guchen",
        "character",
        None,
        "顾沉",
        "主角",
        "28岁黑曜家族掌权人，深邃眉眼，微卷黑发，高定黑色双排扣风衣配暗红领带",
        "顾沉四视图定妆设定图，高挑俊美冷峻气场，黑色修身长风衣，微湿碎发，电影级明暗交界线",
        [1, 2],
        True,
        "低沉磁性青叔音，自带压迫感与疏离感",
    )
    add_asset(
        "ast_victor",
        "character",
        None,
        "维克多",
        "配角",
        "45岁幕后反派，银灰背头，金丝单边眼镜，酒红丝绒西装",
        "维克多四视图定妆设定图，深沉阴鸷气场，银灰背头配金丝眼镜，暗调油画质感",
        [1],
        False,
        "阴沉沙哑中老年男声，语调缓慢优雅却危险",
    )

    cliff_url, _ = add_asset(
        "ast_scene_cliff",
        "scene",
        None,
        "北美海岸悬崖庄园·雨夜露台",
        None,
        "哥特复古石柱露台俯瞰惊涛骇浪，暴雨倾盆，冷蓝闪电划破乌云，廊灯泛着暖黄微光",
        "北美海岸悬崖复古庄园雨夜露台宽幅空镜，暴雨倾盆，海浪与闪电交织，暖黄廊灯与冷蓝夜空强烈对比",
        [1],
        True,
    )
    add_asset(
        "ast_scene_cliff_wide",
        "scene",
        "ast_scene_cliff",
        "露台远景 · 钟楼狙击视角",
        None,
        "从高处钟楼俯瞰整个庄园露台与海岸线，雨幕中光影交错",
        "高空俯拍视角，悬崖庄园雨夜露台全景，冷雨氛围，电影级景深",
        [1],
        True,
    )
    hall_url, _ = add_asset(
        "ast_scene_hall",
        "scene",
        None,
        "庄园复古大厅·水晶吊灯",
        None,
        "挑高大理石走廊与巨型巴洛克水晶吊灯，墙面挂着暗金古典油画",
        "复古豪门庄园挑高大厅空镜，巨型水晶吊灯，大理石立柱反射冷暖光影",
        [1],
        True,
    )
    vault_url, _ = add_asset(
        "ast_scene_vault",
        "scene",
        None,
        "地下秘密档案室",
        None,
        "赛博冷蓝全息投影与复古铜质书架并存的密室，红色警戒灯带环绕",
        "地下秘密档案室空镜，冷蓝全息航线投影，金属卷宗架，高对比悬疑光影",
        [2],
        True,
    )

    watch_url, _ = add_asset(
        "ast_prop_watch",
        "prop",
        None,
        "星渊加密怀表",
        None,
        "雕花古铜怀表，表盖内嵌微型蓝光星图芯片，特写精致金属拉丝质感",
        "关键道具特写，复古雕花黄铜怀表半开，内部泛出幽蓝全息星图微光，深色纯底背景",
        [1, 2],
        True,
    )

    # Seed Shots for Episode 1 (3 shots: 2 ready with real playable MP4 + version history, 1 pending) & Episode 2 (2 pending)
    ep1_shots = [
        {
            "id": "shot_demo_1",
            "order": 1,
            "scene_code": "1-1",
            "scene_title": "1-1 北美海岸悬崖庄园·雨夜露台 夜 外",
            "mode": "multi_ref",
            "duration": 5,
            "prompt": (
                "【全局设定】2D半厚涂漫剧电影质感，暴雨倾盆，冷蓝闪电与暖黄廊灯交错。\n"
                "S01 5秒\n"
                "c01, 2.5秒：中近景缓缓推镜，参考 @图片1 林晚 端着银质托盘立在 @图片3 海岸悬崖露台 廊柱阴影下，雨水顺着石檐滴落。\n"
                "c02, 2.5秒：镜头下摇至手部特写，林晚指尖悄然扣住托盘底部泛着微光的 @图片4 星渊加密怀表 芯片，眼神冷冽抬眸。"
            ),
            "bound": [
                {"slot": 1, "asset_id": "ast_linwan", "name": "林晚", "category": "character", "image_url": lin_url},
                {"slot": 2, "asset_id": "ast_guchen", "name": "顾沉", "category": "character", "image_url": gu_url},
                {"slot": 3, "asset_id": "ast_scene_cliff", "name": "北美海岸悬崖庄园·雨夜露台", "category": "scene", "image_url": cliff_url},
                {"slot": 4, "asset_id": "ast_prop_watch", "name": "星渊加密怀表", "category": "prop", "image_url": watch_url},
            ],
            "render_video": True,
        },
        {
            "id": "shot_demo_2",
            "order": 2,
            "scene_code": "1-1",
            "scene_title": "1-1 北美海岸悬崖庄园·雨夜露台 夜 外",
            "mode": "first_last_frame",
            "duration": 5,
            "prompt": (
                "【全局设定】高燃动作漫剧运镜，闪电瞬间照亮人物面部轮廓。\n"
                "S02 5秒\n"
                "c01, 2秒：@图片2 顾沉 背对海风微微侧头，西装衣角在狂风中翻飞，嘴角勾起冷笑。\n"
                "c02, 3秒：雷声炸响，@图片1 林晚 反手抛起银盘，借闪光掩护旋身逼近，短刃寒光一闪。"
            ),
            "bound": [
                {"slot": 1, "asset_id": "ast_linwan_battle", "name": "林晚 · 雨夜战损", "category": "character", "image_url": lin_url},
                {"slot": 2, "asset_id": "ast_guchen", "name": "顾沉", "category": "character", "image_url": gu_url},
                {"slot": 3, "asset_id": "ast_scene_cliff", "name": "北美海岸悬崖庄园·雨夜露台", "category": "scene", "image_url": cliff_url},
            ],
            "render_video": True,
        },
        {
            "id": "shot_demo_3",
            "order": 3,
            "scene_code": "1-2",
            "scene_title": "1-2 庄园复古大厅·水晶吊灯 夜 内",
            "mode": "multi_ref",
            "duration": 6,
            "prompt": (
                "【全局设定】室内暖金水晶灯与窗外冷蓝闪电交织，极具戏剧张力。\n"
                "S03 6秒\n"
                "c01, 3秒：狙击子弹击碎大厅油画，木屑飞溅，@图片1 林晚 猛然拽住 @图片2 顾沉 领带闪入大理石柱后。\n"
                "c02, 3秒：镜头急速拉远仰拍二楼阴影，维克多摇晃红酒杯冷笑俯视。"
            ),
            "bound": [
                {"slot": 1, "asset_id": "ast_linwan", "name": "林晚", "category": "character", "image_url": lin_url},
                {"slot": 2, "asset_id": "ast_guchen", "name": "顾沉", "category": "character", "image_url": gu_url},
                {"slot": 3, "asset_id": "ast_scene_hall", "name": "庄园复古大厅·水晶吊灯", "category": "scene", "image_url": hall_url},
            ],
            "render_video": False,
        },
    ]

    for s in ep1_shots:
        ff_url, ff_path = None, None
        vid_url, vid_path = None, None
        status = "pending"

        # Generate a first keyframe for shot 2 to demonstrate dual-mode first_last_frame
        if s["mode"] == "first_last_frame" or s["render_video"]:
            ff_p = pdir / "frames" / f"{s['id']}_first.png"
            render_mock_image(
                ff_p,
                title=f"片段 {s['order']} · 首帧关键帧",
                subtitle=s["scene_title"],
                category="shot",
                ratio="9:16",
                badge="首帧 KEYFRAME",
                seed_extra=s["id"] + "_ff",
            )
            ff_url = to_media_url(ff_p)
            ff_path = str(ff_p)

        if s["render_video"]:
            v_p = pdir / "shots" / f"{s['id']}_v1.mp4"
            render_mock_video(
                v_p,
                title=f"片段 {s['order']} · {s['scene_code']}",
                prompt=s["prompt"],
                ratio="9:16",
                duration=4,
                poster_image_path=Path(ff_path) if ff_path else None,
                badge=f"DEMO EP01 · S{s['order']:02d}",
            )
            vid_url = to_media_url(v_p)
            vid_path = str(v_p)
            status = "ready"

        conn.execute(
            """
            INSERT INTO shots (id, episode_id, project_id, order_index, scene_code, scene_title, prompt,
                               bound_assets_json, generation_mode, first_frame_url, first_frame_path,
                               video_model_id, image_model_id, resolution, duration, video_url, video_path,
                               status, created_at, updated_at)
            VALUES (?, 'ep_demo_1', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prov_vid_mock_draft', 'prov_img_mock_fast',
                    '720P', ?, ?, ?, ?, ?, ?)
            """,
            (
                s["id"],
                pid,
                s["order"],
                s["scene_code"],
                s["scene_title"],
                s["prompt"],
                dumps(s["bound"]),
                s["mode"],
                ff_url,
                ff_path,
                s["duration"],
                vid_url,
                vid_path,
                status,
                ts,
                ts,
            ),
        )
        if ff_url and ff_path:
            conn.execute(
                """
                INSERT INTO shot_versions (id, shot_id, version_number, kind, label, media_url, media_path,
                                           prompt, model_id, resolution, duration, is_selected, created_at)
                VALUES (?, ?, 1, 'first_frame', '首帧V01-示例关键帧', ?, ?, ?, 'prov_img_mock_fast', '2K', 0, 1, ?)
                """,
                (f"sv_{s['id']}_ff1", s["id"], ff_url, ff_path, s["prompt"], ts),
            )
        if vid_url and vid_path:
            conn.execute(
                """
                INSERT INTO shot_versions (id, shot_id, version_number, kind, label, media_url, media_path,
                                           prompt, model_id, resolution, duration, is_selected, created_at)
                VALUES (?, ?, 1, 'video', 'V001-初始演示视频', ?, ?, ?, 'prov_vid_mock_draft', '720P', ?, 1, ?)
                """,
                (f"sv_{s['id']}_v1", s["id"], vid_url, vid_path, s["prompt"], s["duration"], ts),
            )

    # Seed 2 pending shots for Episode 2
    for idx, (sc_code, sc_title, pr) in enumerate(
        [
            (
                "2-1",
                "2-1 地下秘密档案室 夜 内",
                "【全局设定】冷蓝全息投影与复古金属卷宗交错。\nS01 5秒\nc01, 5秒：@图片1 林晚 将 @图片3 星渊加密怀表 按入读卡槽，表盖弹开，蓝色航线星图升腾照亮她的脸庞。",
            ),
            (
                "2-1",
                "2-1 地下秘密档案室 夜 内",
                "【全局设定】警报红光闪烁，紧张感拉满。\nS02 5秒\nc01, 5秒：红色警示灯亮起，@图片2 顾沉 拔枪上膛，与 @图片1 林晚 背靠背戒备铁门方向，镜头360度环绕半圈。",
            ),
        ],
        start=1,
    ):
        conn.execute(
            """
            INSERT INTO shots (id, episode_id, project_id, order_index, scene_code, scene_title, prompt,
                               bound_assets_json, generation_mode, video_model_id, image_model_id, resolution,
                               duration, status, created_at, updated_at)
            VALUES (?, 'ep_demo_2', ?, ?, ?, ?, ?, ?, 'multi_ref', 'prov_vid_mock_draft', 'prov_img_mock_fast',
                    '720P', 5, 'pending', ?, ?)
            """,
            (
                f"shot_demo_2_{idx}",
                pid,
                idx,
                sc_code,
                sc_title,
                pr,
                dumps(
                    [
                        {"slot": 1, "asset_id": "ast_linwan", "name": "林晚", "category": "character", "image_url": lin_url},
                        {"slot": 2, "asset_id": "ast_guchen", "name": "顾沉", "category": "character", "image_url": gu_url},
                        {"slot": 3, "asset_id": "ast_prop_watch", "name": "星渊加密怀表", "category": "prop", "image_url": watch_url},
                        {"slot": 4, "asset_id": "ast_scene_vault", "name": "地下秘密档案室", "category": "scene", "image_url": vault_url},
                    ]
                ),
                ts,
                ts,
            ),
        )
