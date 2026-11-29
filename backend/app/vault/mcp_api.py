from datetime import datetime, timezone
from typing import Annotated, Literal

import orjson
from fastapi import HTTPException
from pydantic import ConfigDict, Field, StringConstraints
from sqlalchemy import func, select

from app.db import db
from app.shared.mcp_read import Input, IntId, Paged, page_rows, read_provider, read_tool
from app.shared.mcp_write import Write, add_writes, existing_write_tool, write_tool
from . import mcp_sync, routes
from .intake import seal_entry
from .models import VaultAccount, VaultAttachment, VaultAuditLog, VaultItem
from .routes import _audit


def get_vault_status(args):
    """查看密码库是否已初始化，以及条目、收藏、回收站和附件的数量。"""
    active, favorite, deleted = db.session.execute(select(
        func.count().filter(VaultItem.deleted_at.is_(None)),
        func.count().filter(VaultItem.deleted_at.is_(None), VaultItem.favorite.is_(True)),
        func.count().filter(VaultItem.deleted_at.is_not(None)),
    ).select_from(VaultItem)).one()
    return {'initialized': bool(db.session.scalar(select(VaultAccount.id).limit(1))),
            'items': active, 'favorites': favorite, 'deleted': deleted,
            'attachments': db.session.scalar(select(func.count()).select_from(VaultAttachment))}


def list_vault_audit(args):
    """分页查看密码库操作类型及时间。"""
    query = select(VaultAuditLog.id, VaultAuditLog.action, VaultAuditLog.item_id, VaultAuditLog.created_at)
    return page_rows(query.order_by(VaultAuditLog.id.desc()), args)


class VaultEntries(Paged):
    trashed: bool = Field(default=False, description='查询回收站中的条目。', examples=[False])


def list_vault_entries(args):
    """分页查看条目 ID、收藏状态和更新时间，用于定位要修改的条目。"""
    query = select(VaultItem.id, VaultItem.favorite, VaultItem.updated_at, VaultItem.deleted_at)
    condition = VaultItem.deleted_at.is_not(None) if args.trashed else VaultItem.deleted_at.is_(None)
    return page_rows(query.where(condition).order_by(VaultItem.id.desc()), args)


mcp_provider = read_provider('密码库', 'vault', '管理密码库。解锁、检索和账号密文处理由客户端在本地完成。', {
    'get_vault_status': read_tool('查看密码库状态', '状态与审计', Input, get_vault_status),
    'list_vault_audit': read_tool('查询密码库审计', '状态与审计', Paged, list_vault_audit),
    'list_vault_entries': read_tool('列出条目状态', '状态与审计', VaultEntries, list_vault_entries),
    'read_vault_data': mcp_sync.READ_DATA_TOOL,
})


class VaultEntryChange(Write):
    item_id: IntId = Field(description='从条目列表获取的 ID。', examples=[1])
    expected_key: mcp_sync.Key | None = Field(default=None, description='本地解锁时的库版本。', examples=[mcp_sync.KEY_SAMPLE])
    expected_item_nonce: mcp_sync.Nonce | None = Field(default=None, description='读取时的条目版本。', examples=[mcp_sync.NONCE_SAMPLE])


class TrashChange(VaultEntryChange):
    trashed: bool = Field(description='true 移入回收站，false 恢复。', examples=[True])


def _item(args):
    if args.expected_key is not None:
        routes._lock_item_write(sqlite_write_started=True)
        mcp_sync._check_context(args)
    item = mcp_sync._entry(args.item_id, lock=True)
    if args.expected_item_nonce is not None:
        mcp_sync._check_entry(item, args.expected_item_nonce)
    return item


def set_vault_favorite(args):
    """设置一个正常条目的收藏状态，保留其加密内容。"""
    item = _item(args)
    if item.deleted_at is not None:
        raise HTTPException(409, '请先恢复回收站条目')
    if args.favorite is None:
        raise HTTPException(400, '请填写 favorite')
    if bool(item.favorite) != args.favorite:
        item.favorite = args.favorite
        _audit('updated', item.id)
    return {'id': item.id, 'favorite': bool(item.favorite)}


def set_vault_trash_state(args):
    """将条目移入回收站或恢复，附件随条目保留。"""
    item = _item(args)
    if (item.deleted_at is not None) != args.trashed:
        item.deleted_at = datetime.now(timezone.utc) if args.trashed else None
        _audit('trashed' if args.trashed else 'restored', item.id)
    return {'id': item.id, 'trashed': args.trashed}


def mark_vault_entry_used(args):
    """更新正常账号的最近使用时间并写入审计。"""
    item = _item(args)
    if item.deleted_at is not None:
        raise HTTPException(409, '请先恢复回收站条目')
    item.last_used_at = datetime.now(timezone.utc)
    _audit('used', item.id)
    return {'id': item.id, 'last_used_at': item.last_used_at.isoformat()}


class EntryAction(mcp_sync.EntryMutation):
    action: Literal['favorite', 'mark_used', 'purge'] = Field(
        description='设置收藏、记录最近使用或永久删除已在回收站的账号。', examples=['favorite'])
    favorite: bool | None = Field(default=None, description='favorite 操作需填写是否收藏。', examples=[True])


def manage_vault_entry(args):
    """设置收藏、记录使用或永久删除已在回收站的账号及附件。"""
    if args.action == 'favorite':
        return set_vault_favorite(args)
    if args.action == 'purge':
        return mcp_sync.purge_vault_entry(args)
    return mark_vault_entry_used(args)


class AddPassword(Input):
    # Keep the password verbatim, including leading and trailing spaces.
    model_config = ConfigDict(str_strip_whitespace=False)
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=300)] = Field(
        description='密码库里显示的名称。', examples=['我的邮箱'])
    username: str = Field(default='', max_length=500, description='登录账号。', examples=['me@example.test'])
    password: str = Field(min_length=1, max_length=4096, description='要保存的密码原文。', examples=['示例口令'])
    website: str = Field(default='', max_length=500, description='所属网站或服务名。', examples=['邮箱'])


def add_password(args, token_id):
    """根据名称、账号和密码新增一条记录，直接加密入库。"""
    def save():
        routes._lock_item_write()
        account = db.session.scalar(select(VaultAccount).limit(1))
        if not account or not account.intake_key:
            raise HTTPException(409, '请先在网页解锁一次密码库，自动准备添加密码所需的公钥')
        now = datetime.now(timezone.utc).isoformat()
        blob = seal_entry(orjson.loads(account.intake_key)['public_key'], {
            'v': 1, 'service': args.name, 'username': args.username, 'site_name': args.website.strip(),
            'type': 'Website', 'category': 'Other', 'group_id': '', 'password': {'value': args.password},
            'password_updated_at': now, 'password_history': [], 'urls': [],
        })
        item = routes.create_entry_record({'blob': blob, 'password_updated_at': now})
        db.session.commit()
        return {'id': item.id}

    return routes._retry_locked(save)()


mcp_provider = add_writes(mcp_provider, {
    'add_password': existing_write_tool('添加密码', '条目管理', AddPassword, add_password),
    'set_vault_trash_state': write_tool('移动或恢复条目', '条目管理', TrashChange, set_vault_trash_state),
    'manage_vault_entry': write_tool('收藏、记录使用或永久删除', '条目管理', EntryAction, manage_vault_entry),
    **mcp_sync.WRITES,
})
