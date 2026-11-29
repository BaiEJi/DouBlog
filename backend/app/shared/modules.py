"""
模块化日志标识：每个能力一个 sys_name（doublog.<module>），随记录覆盖发送到日志查询模块。

- 请求路径 → 模块映射（全局异常处理与请求日志用它标注来源模块）
- mod_logger(module) 返回带 sys_name 覆盖的 LoggerAdapter
- 日志上报配置（开关/服务地址/级别）持久化在 data/logs_config.json，管理页读写
"""
import json
import logging
import os
import threading

from app.config import settings

#: 请求路径前缀 → 模块名（按最长前缀优先顺序排列）
#: diary / bookmarks / assets 已并入 blog 子域，sys_name 统一 doublog.blog
MODULE_BY_PREFIX = (
    ('/api/subs', 'subs'),
    ('/api/diary', 'blog'),
    ('/api/vault', 'vault'),
    ('/api/pwsvc', 'pwsvc'),
    ('/api/v1', 'sdklogs'),
    ('/api/admin', 'system'),
    ('/api/home', 'system'),
    ('/api/apihub', 'apihub'),
    ('/api/todo', 'todo'),
    ('/mcp/', 'confcenter'),
    ('/api/gamemap', 'gamemap'),
    ('/api/practice', 'practice'),
    ('/api/steamidler', 'steamidler'),
    ('/api/confcenter', 'confcenter'),
    ('/api/clash', 'clash'),
    ('/api/devtoolbox', 'devtoolbox'),
    ('/api/mindmap', 'mindmap'),
    ('/api/pulse', 'pulse'),
    ('/api/bookmarks', 'blog'),
    ('/api/auth', 'shared'),
    ('/api/workspaces', 'blog'),
    ('/api/posts', 'blog'),
    ('/api/images', 'blog'),
    ('/api/export', 'blog'),
    ('/api/assets', 'blog'),
)

ALL_MODULES = ('blog', 'vault', 'pwsvc', 'sdklogs', 'subs', 'apihub', 'system', 'todo',
               'gamemap', 'practice', 'steamidler', 'confcenter', 'clash',
               'devtoolbox', 'mindmap', 'pulse', 'shared', 'main')

#: 有数据库表的模块（init_db 逐个调用其 ensure_migrations 钩子；
#: diary 并入 blog 后其迁移由 blog 的 ensure_migrations 链式调用）
MODULES_WITH_DB = ('blog', 'vault', 'pwsvc', 'sdklogs', 'subs', 'apihub',
                   'system', 'todo', 'gamemap', 'practice', 'steamidler', 'confcenter', 'mindmap', 'pulse')

SYS_PREFIX = 'doublog'


def module_for_path(path: str) -> str:
    for prefix, mod in MODULE_BY_PREFIX:
        if path.startswith(prefix):
            return mod
    return 'main'


def sys_name_for(module: str) -> str:
    return f'{SYS_PREFIX}.{module}'


# ─── 上报配置（管理页可改，落 data/logs_config.json）────────

_LOCK = threading.Lock()


def logs_config_path() -> str:
    from app.db import _runtime_context
    runtime = _runtime_context.get()
    return os.path.join(runtime.data_dir if runtime else settings.data_dir, 'logs_config.json')


def load_logs_config() -> dict:
    """上报配置：文件 > 环境默认。enabled/url/level 三项。"""
    cfg = {
        'enabled': settings.logs_send_json,
        'url': settings.logs_send_url,
        'level': 'INFO',             # 外发最低级别：INFO（全量采集）/ WARNING（只收告警）
    }
    try:
        with open(logs_config_path(), encoding='utf-8') as f:
            stored = json.load(f)
        if isinstance(stored, dict):
            if isinstance(stored.get('enabled'), bool):
                cfg['enabled'] = stored['enabled']
            if isinstance(stored.get('url'), str) and stored['url'].startswith('http'):
                cfg['url'] = stored['url'].strip()
            if stored.get('level') in ('INFO', 'WARNING'):
                cfg['level'] = stored['level']
    except (OSError, ValueError):
        pass
    return cfg


def save_logs_config(cfg: dict):
    with _LOCK:
        from app.shared.files import atomic_write_json
        atomic_write_json(logs_config_path(), {
            'enabled': bool(cfg['enabled']), 'url': str(cfg['url']).strip(),
            'level': cfg['level'] if cfg['level'] in ('INFO', 'WARNING') else 'WARNING'})


class _SysNameAdapter(logging.LoggerAdapter):
    """持有模块名（不是 logger 名），注入 extra.sys_name=doublog.<module> 记录级覆盖。"""

    def __init__(self, module: str):
        super().__init__(logging.getLogger(f'{SYS_PREFIX}.{module}'), {})
        self.module = module

    def process(self, msg, kwargs):
        extra = kwargs.setdefault('extra', {})
        extra.setdefault('sys_name', sys_name_for(self.module))
        return msg, kwargs


def mod_logger(module: str) -> _SysNameAdapter:
    """按模块取日志器：logger.warning(...) 自动以 sys_name=doublog.<module> 上报。"""
    return _SysNameAdapter(module)
