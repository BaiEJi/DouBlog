from base64 import b64decode
from datetime import datetime, timezone
from functools import cached_property, wraps
from typing import Annotated
from unicodedata import normalize
from uuid import uuid4

import orjson
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.serialization import load_der_private_key
from fastapi import HTTPException
from pydantic import Field, StringConstraints
from sqlalchemy import select

from app.db import db
from app.shared.mcp_read import Input, IntId, Paged, read_provider, read_tool
from app.shared.mcp_write import ContentText, add_writes, existing_write_tool, response_data
from . import routes
from .default_setup import _wrap_key, unwrap_fixed_material
from .intake import INTAKE_PREFIX, unwrap_intake_key
from .models import VaultAccount, VaultItem


Name = Annotated[str, StringConstraints(min_length=1, max_length=300),
                 Field(description='在密码库显示的账号名称。', examples=['个人邮箱'])]
Password = Annotated[ContentText, Field(min_length=1, max_length=4096,
                                       description='要保存的密码，保留前后空格。', examples=['示例密码'])]


class CreateGroup(Input):
    name: str = Field(min_length=1, max_length=40, description='分组名称。已存在同名分组时返回该分组。', examples=['个人'])


class PasswordDetails(Input):
    username: str = Field(default='', max_length=500, description='登录账号。', examples=['me@example.test'])
    website: str = Field(default='', max_length=500, description='所属网站或应用名称。', examples=['邮箱'])
    url: str = Field(default='', max_length=2048, description='主登录网址。', examples=['https://example.test/login'])
    notes: str = Field(default='', max_length=16000, description='账号备注。', examples=['收取个人邮件'])
    group_id: str | None = Field(default=None, min_length=1, max_length=128,
                                 description='分组 ID，来自新增分组的返回值。传 null 表示未分组。', examples=['g_123'])


class AddPassword(PasswordDetails):
    name: Name
    password: Password


class PasswordId(Input):
    item_id: IntId = Field(description='账号 ID，可用查找密码获取。', examples=[12])


class UpdatePassword(PasswordDetails, PasswordId):
    name: Name | None = Field(default=None, description='新的账号名称。', examples=['个人邮箱'])
    password: Password | None = Field(default=None, description='新的密码，保留前后空格。', examples=['示例密码'])


class FindPassword(Paged):
    query: str = Field(default='', max_length=300, description='按名称、网站、登录账号或分组搜索。', examples=['个人邮箱'])
    item_id: IntId | None = Field(default=None, description='按账号 ID 查看单条记录。', examples=[12])
    include_password: bool = Field(default=False, description='返回当前密码原文，仅用于按 ID 查看单条记录。', examples=[False])


def _account():
    account = db.session.scalar(select(VaultAccount).limit(1))
    if account is None:
        raise HTTPException(409, '请先在网页初始化密码库')
    return account


def _item(item_id, *, lock=False, active=True):
    item = db.session.get(VaultItem, item_id, with_for_update=lock)
    if item is None or (active and item.deleted_at is not None):
        raise HTTPException(404, '账号不存在')
    return item


class VaultCipher:
    def __init__(self, account):
        self.account = account
        try:
            self.key = unwrap_fixed_material(orjson.loads(account.kdf_params), account.kdf_salt,
                                             orjson.loads(account.wrapped_vault_key))
        except (KeyError, TypeError, ValueError):
            raise HTTPException(409, '当前密码库无法解锁') from None
        self.aes = AESGCM(self.key)

    @cached_property
    def intake_private_key(self):
        material = orjson.loads(self.account.intake_key)
        box = material['wrapped_private_key']
        private_key = self.aes.decrypt(b64decode(box['n'], validate=True), b64decode(box['ct'], validate=True), None)
        return load_der_private_key(private_key, password=None)

    def open(self, raw):
        box = orjson.loads(raw)
        nonce = b64decode(box['n'], validate=True)
        ciphertext = b64decode(box['ct'], validate=True)
        aes = self.aes
        if ciphertext.startswith(INTAKE_PREFIX):
            split = len(INTAKE_PREFIX) + 256
            key = unwrap_intake_key(self.intake_private_key, ciphertext[len(INTAKE_PREFIX):split])
            aes = AESGCM(key)
            ciphertext = ciphertext[split:]
        return orjson.loads(aes.decrypt(nonce, ciphertext, None))

    def item(self, item):
        try:
            data = self.open(item.blob)
            if not isinstance(data, dict):
                raise TypeError
            return data
        except (AttributeError, InvalidTag, KeyError, TypeError, ValueError):
            raise HTTPException(409, '账号密文无法读取') from None

    def groups(self):
        if self.account.group_catalog is None:
            return []
        try:
            groups = self.open(self.account.group_catalog)
            if not isinstance(groups, list) or any(
                not isinstance(group['id'], str) or not isinstance(group['name'], str) for group in groups
            ):
                raise TypeError
            return groups
        except (InvalidTag, KeyError, TypeError, ValueError):
            raise HTTPException(409, '分组目录无法读取') from None

    def seal(self, data):
        return _wrap_key(self.key, orjson.dumps(data))


def _write(operation):
    @wraps(operation)
    def run(args, _token_id):
        @routes._retry_locked
        def save():
            result = operation(args)
            db.session.commit()
            return result
        return save()
    return run


@_write
def create_group(args):
    """新增一个分组。重名时返回已有分组的 ID。"""
    routes._lock_bulk_write()
    account = _account()
    cipher = VaultCipher(account)
    groups = cipher.groups()
    name = normalize('NFC', args.name)
    if name in {'未分组', '全部分组'}:
        raise HTTPException(400, '请换一个分组名称')
    existing = next((group for group in groups if group['name'].casefold() == name.casefold()), None)
    if existing:
        return existing
    group = {'id': f'g_{uuid4()}', 'name': name}
    nonce = orjson.loads(account.group_catalog)['n'] if account.group_catalog else None
    response_data(routes.replace_group_catalog(account.kdf_salt, nonce, cipher.seal([*groups, group])))
    return group


def _apply_details(data, fields, cipher):
    for source, target in [('name', 'service'), ('website', 'site_name'), ('username', 'username'), ('notes', 'notes')]:
        if source in fields and fields[source] is not None:
            data[target] = fields[source]
    if 'group_id' in fields:
        group_id = fields['group_id']
        if group_id and not any(group['id'] == group_id for group in cipher.groups()):
            raise HTTPException(400, '分组不存在，请先新增分组')
        data['group_id'] = group_id or ''
    if 'url' in fields:
        urls = data.get('urls') or []
        url = fields['url']
        data['urls'] = [{**(urls[0] if urls else {}), 'value': url}, *urls[1:]] if url else urls[1:]


@_write
def add_password(args):
    """新增一条密码记录。填写名称和密码即可保存，也可指定网站、登录账号和分组。"""
    routes._lock_item_write()
    cipher = VaultCipher(_account())
    now = datetime.now(timezone.utc).isoformat()
    data = {'v': 1, 'type': 'Website', 'category': 'Other', 'group_id': '', 'password': {'value': args.password},
            'password_updated_at': now, 'password_history': [], 'urls': []}
    _apply_details(data, args.model_dump(exclude_unset=True), cipher)
    blob = cipher.seal(data)
    if not routes._valid_box(blob):
        raise HTTPException(400, '账号资料超过大小限制')
    item = routes.create_entry_record({'blob': blob, 'password_updated_at': now})
    return {'id': item.id, 'name': data['service']}


@_write
def update_password(args):
    """按账号 ID 修改密码或资料。只修改传入的字段，旧密码进入历史。"""
    routes._lock_item_write()
    cipher = VaultCipher(_account())
    item = _item(args.item_id, lock=True)
    data = cipher.item(item)
    fields = args.model_dump(exclude_unset=True, exclude={'item_id'})
    if not fields or not any(value is not None or field == 'group_id' for field, value in fields.items()):
        raise HTTPException(400, '请提供要修改的字段')
    _apply_details(data, fields, cipher)
    updated = {}
    old = (data.get('password') or {}).get('value')
    if args.password is not None and args.password != old:
        now = datetime.now(timezone.utc).isoformat()
        if old:
            history = data.get('password_history') or []
            previous = data.get('password_updated_at') or (
                item.password_updated_at.isoformat() if item.password_updated_at else None
            ) or (
                history[-1].get('replacedAt') if history else None
            ) or item.created_at.isoformat()
            data['password_history'] = [*history, {'value': old, 'createdAt': previous, 'replacedAt': now, 'reason': ''}]
        data['password'] = {'value': args.password}
        data['password_updated_at'] = updated['password_updated_at'] = now
    blob = cipher.seal(data)
    if not routes._valid_box(blob):
        raise HTTPException(400, '账号资料超过大小限制')
    routes.replace_entry_record(item, {'blob': blob, **updated})
    return {'id': item.id, 'name': data.get('service', '')}


@_write
def delete_password(args):
    """把账号移入最近删除，可在网页恢复。"""
    routes._lock_item_write()
    item = _item(args.item_id, lock=True, active=False)
    routes.trash_entry_record(item)
    return {'id': item.id, 'trashed': True}


def _first_text(*values):
    return next((value for value in values if isinstance(value, str) and value), '')


def _summary(item, data, groups, *, include_url=False):
    identities = data.get('identities')
    identity = next((value for identity in (identities if isinstance(identities, list) else [])
                     if isinstance(identity, dict) and identity.get('role') != 'recovery'
                     and (value := _first_text(identity.get('value')))), '')
    result = {
        'id': item.id, 'name': _first_text(data.get('service')), 'website': _first_text(data.get('site_name')),
        'username': _first_text(data.get('login'), data.get('username'), data.get('email'), data.get('phone'),
                                identity, data.get('account_id')),
        'group': groups.get(_first_text(data.get('group_id')), '未分组'),
    }
    if include_url:
        urls = data.get('urls')
        result['url'] = next((value for url in (urls if isinstance(urls, list) else [])
                              if isinstance(url, dict) and (value := _first_text(url.get('value')))), '')
    return result


def _active_summaries(cipher, groups, *, include_url=False):
    rows = db.session.scalars(select(VaultItem).where(VaultItem.deleted_at.is_(None))
                              .order_by(VaultItem.id.desc()).execution_options(yield_per=100))
    try:
        for item in rows:
            try:
                data = cipher.item(item)
            except HTTPException:
                yield None
                continue
            yield _summary(item, data, groups, include_url=include_url)
    finally:
        rows.close()


def list_passwords(args):
    """查看所有可读取的账号。返回账号 ID、名称、网站、登录账号和分组，不返回密码或其他密钥。适合第一次访问密码库时调用。"""
    cipher = VaultCipher(_account())
    groups = {group['id']: group['name'] for group in cipher.groups()}
    items, unreadable = [], 0
    for row in _active_summaries(cipher, groups):
        if row is None:
            unreadable += 1
        else:
            items.append(row)
    return {'items': items, 'total': len(items), 'unreadable': unreadable}


def find_password(args):
    """搜索账号并返回名称、网站、登录账号和分组。可按 ID 单独读取当前密码。"""
    if args.include_password and args.item_id is None:
        raise HTTPException(400, '读取密码原文请指定账号 ID')
    cipher = VaultCipher(_account())
    groups = {group['id']: group['name'] for group in cipher.groups()}
    if args.item_id is not None:
        item = _item(args.item_id)
        data = cipher.item(item)
        result = _summary(item, data, groups, include_url=True)
        if args.include_password:
            result['password'] = (data.get('password') or {}).get('value')
        return result
    offset = (args.page - 1) * args.page_size
    terms = args.query.casefold().split()
    results, skipped = [], 0
    for row in _active_summaries(cipher, groups, include_url=True):
        if row is None:
            skipped += 1
            continue
        searchable = ' '.join(row[field] for field in ('name', 'website', 'username', 'url', 'group')).casefold()
        if not all(term in searchable for term in terms):
            continue
        if offset:
            offset -= 1
            continue
        results.append(row)
        if len(results) > args.page_size:
            break
    return {'items': results[:args.page_size], 'has_more': len(results) > args.page_size, 'unreadable': skipped}


mcp_provider = add_writes(read_provider('密码库', 'vault', '使用账号 ID 管理密码。', {
    'list_passwords': read_tool('查看所有账号', '密码', Input, list_passwords),
    'find_password': read_tool('查找密码', '密码', FindPassword, find_password),
}), {
    'add_password': existing_write_tool('新增密码', '密码', AddPassword, add_password),
    'update_password': existing_write_tool('修改密码', '密码', UpdatePassword, update_password),
    'delete_password': existing_write_tool('删除密码', '密码', PasswordId, delete_password),
    'create_group': existing_write_tool('新增分组', '分组', CreateGroup, create_group),
})
