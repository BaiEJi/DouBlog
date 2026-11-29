from base64 import b64decode
from datetime import datetime, timezone
from functools import cached_property, wraps
from typing import Annotated, Literal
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
Password = Annotated[ContentText, Field(max_length=4096, description='要保存的密码，保留前后空格。', examples=['示例密码'])]
SECRET_KINDS = Literal['2fa_secret', 'backup_code', 'pin', 'api_key', 'recovery_key', 'security_question']
DETAIL_TEXT_FIELDS = {'nickname': 'account_id', 'notes': 'notes', 'purpose': 'purpose',
                      'app_name': 'app_name', 'real_name': 'real_name'}


class CreateGroup(Input):
    name: str = Field(min_length=1, max_length=40, description='分组名称。已存在同名分组时返回该分组。', examples=['个人'])


class LoginUrl(Input):
    value: str = Field(max_length=2048, description='登录网址。', examples=['https://example.test/sso'])
    label: str = Field(default='', max_length=500, description='网址标签。', examples=['单点登录'])


class VaultSecret(Input):
    kind: SECRET_KINDS = Field(description='密钥类型，可用 2fa_secret、backup_code、pin、api_key、recovery_key、security_question。',
                               examples=['pin'])
    value: ContentText = Field(description='密钥或答案原文。', examples=['demo-pin'])
    question: str = Field(default='', description='安全问题，仅用于 security_question。', examples=['示例问题'])


class CustomField(Input):
    key: str = Field(description='字段名称。', examples=['租户编号'])
    value: ContentText = Field(description='字段内容。', examples=['demo-001'])
    secret: bool = Field(default=False, description='是否将字段内容作为机密。', examples=[False])


class PasswordDetails(Input):
    username: str = Field(default='', max_length=500, description='登录账号。', examples=['me@example.test'])
    nickname: str = Field(default='', description='账号昵称。', examples=['办公账号'])
    website: str = Field(default='', max_length=500, description='所属网站或应用名称。', examples=['邮箱'])
    url: str = Field(default='', max_length=2048, description='主登录网址。', examples=['https://example.test/login'])
    url_label: str = Field(default='', max_length=500, description='主登录网址的标签。', examples=['网页入口'])
    notes: ContentText = Field(default='', max_length=16000, description='账号备注。', examples=['收取个人邮件'])
    purpose: str = Field(default='', description='账号用途。', examples=['项目协作'])
    app_name: str = Field(default='', description='App 名称。', examples=['办公应用'])
    real_name: str = Field(default='', description='账号归属人的实名。', examples=['示例用户'])
    expiry_days: int | None = Field(default=None, ge=0, le=3650,
                                    description='密码到期提醒天数。null 关闭，0 为每次提醒。', examples=[90])
    other_urls: list[LoginUrl] = Field(default_factory=list, description='其他登录地址。编辑时传入完整列表，空数组清空。',
                                      examples=[[{'value': 'https://example.test/sso', 'label': '单点登录'}]])
    secrets: list[VaultSecret] = Field(default_factory=list, description='密钥列表。编辑时传入完整列表，空数组清空。',
                                      examples=[[{'kind': 'pin', 'value': 'demo-pin'}]])
    custom_fields: list[CustomField] = Field(default_factory=list, description='自定义字段。编辑时传入完整列表，空数组清空。',
                                            examples=[[{'key': '租户编号', 'value': 'demo-001', 'secret': False}]])
    group_id: str | None = Field(default=None, min_length=1, max_length=128,
                                 description='分组 ID，可从新增分组或单条账号详情取得。传 null 表示未分组。', examples=['g_123'])


class AddPassword(PasswordDetails):
    name: Name
    password: Password = ''


class PasswordId(Input):
    item_id: IntId = Field(description='账号 ID，可用查找密码获取。', examples=[12])


class UpdatePassword(PasswordDetails, PasswordId):
    name: Name | None = Field(default=None, description='新的账号名称。', examples=['个人邮箱'])
    password: Password | None = Field(default=None, description='新的密码，保留前后空格。空字符串清空密码。', examples=['示例密码'])


class FindPassword(Paged):
    query: str = Field(default='', max_length=300, description='按名称、网站、登录账号或分组搜索。', examples=['个人邮箱'])
    item_id: IntId | None = Field(default=None, description='按账号 ID 查看单条记录。', examples=[12])
    include_password: bool = Field(default=False, description='返回当前密码原文，仅用于按 ID 查看单条记录。', examples=[False])
    include_secrets: bool = Field(default=False, description='返回密钥原文及机密自定义字段的值，仅用于按 ID 查看单条记录。', examples=[False])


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
    for source, target in {'name': 'service', 'website': 'site_name', **DETAIL_TEXT_FIELDS}.items():
        if source in fields and fields[source] is not None:
            data[target] = fields[source]
    if 'username' in fields:
        data['login'] = data['username'] = fields['username']
    if 'group_id' in fields:
        group_id = fields['group_id']
        if group_id and not any(group['id'] == group_id for group in cipher.groups()):
            raise HTTPException(400, '分组不存在，请先新增分组')
        data['group_id'] = group_id or ''
    for field in ('expiry_days', 'secrets', 'custom_fields'):
        if field in fields:
            data[field] = fields[field]
    if {'url', 'url_label', 'other_urls'} & fields.keys():
        urls = data.get('urls')
        urls = urls if isinstance(urls, list) else []
        primary = dict(urls[0]) if urls and isinstance(urls[0], dict) else {'value': ''}
        if 'url' in fields:
            primary['value'] = fields['url']
        if 'url_label' in fields:
            primary['label'] = fields['url_label']
        others = fields.get('other_urls', urls[1:])
        data['urls'] = [primary, *others] if primary.get('value') or primary.get('label') or others else []


@_write
def add_password(args):
    """按网页表单新增账号。名称必填，可同时填写密码、网址、密钥和自定义字段。"""
    routes._lock_item_write()
    cipher = VaultCipher(_account())
    now = datetime.now(timezone.utc).isoformat() if args.password else None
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
    if not any(value is not None or field in {'group_id', 'expiry_days'} for field, value in fields.items()):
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


def _records(value):
    return (entry for entry in value if isinstance(entry, dict)) if isinstance(value, list) else ()


def _summary(item, data, groups, *, include_url=False):
    identity = next((value for identity in _records(data.get('identities'))
                     if identity.get('role') != 'recovery'
                     and (value := _first_text(identity.get('value')))), '')
    login = data.get('login')
    if not isinstance(login, str):
        login = _first_text(data.get('username'), data.get('email'), data.get('phone'), identity, data.get('account_id'))
    result = {
        'id': item.id, 'name': _first_text(data.get('service')), 'website': _first_text(data.get('site_name')),
        'username': login,
        'group': groups.get(_first_text(data.get('group_id')), '未分组'),
    }
    if include_url:
        result['url'] = next((value for url in _records(data.get('urls')) if (value := _first_text(url.get('value')))), '')
    return result


def _detail(item, data, groups, *, include_password, include_secrets):
    result = _summary(item, data, groups)
    result.update({field: _first_text(data.get(key)) for field, key in DETAIL_TEXT_FIELDS.items()})
    urls = data.get('urls')
    urls = urls if isinstance(urls, list) else []
    primary = urls[0] if urls and isinstance(urls[0], dict) else {}
    result.update(
        group_id=_first_text(data.get('group_id')) or None,
        url=_first_text(primary.get('value')),
        url_label=_first_text(primary.get('label')),
        other_urls=[{'value': _first_text(url.get('value')), 'label': _first_text(url.get('label'))}
                    for url in _records(urls[1:])],
        expiry_days=data.get('expiry_days'),
        secrets=[],
        custom_fields=[],
    )
    for secret in _records(data.get('secrets')):
        entry = {'kind': _first_text(secret.get('kind')), 'question': _first_text(secret.get('question'))}
        if include_secrets:
            entry['value'] = _first_text(secret.get('value'))
        result['secrets'].append(entry)
    for field in _records(data.get('custom_fields')):
        entry = {'key': _first_text(field.get('key')), 'secret': bool(field.get('secret'))}
        if include_secrets or not entry['secret']:
            entry['value'] = _first_text(field.get('value'))
        result['custom_fields'].append(entry)
    if include_password:
        result['password'] = (data.get('password') or {}).get('value')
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
    """搜索账号摘要，或按 ID 查看表单全部字段。密码和密钥原文可分别请求。"""
    if (args.include_password or args.include_secrets) and args.item_id is None:
        raise HTTPException(400, '读取密码或密钥原文请指定账号 ID')
    cipher = VaultCipher(_account())
    groups = {group['id']: group['name'] for group in cipher.groups()}
    if args.item_id is not None:
        item = _item(args.item_id)
        return _detail(item, cipher.item(item), groups, include_password=args.include_password,
                       include_secrets=args.include_secrets)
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
