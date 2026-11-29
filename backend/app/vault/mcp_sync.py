"""Ciphertext operations for a Vault MCP client with its own local key."""

import binascii
from base64 import b64decode
from datetime import datetime
from typing import Annotated, Literal

import orjson
from fastapi import HTTPException
from pydantic import AwareDatetime, Field, StringConstraints, model_validator
from pydantic_core import to_jsonable_python
from sqlalchemy import select

from app.db import db
from app.shared.mcp_catalog import McpTool
from app.shared.mcp_read import Input, IntId, Paged, page_rows, read_tool
from app.shared.mcp_write import Write, existing_write_tool, response_data, write_tool
from app.shared.mutations import fingerprint
from . import routes
from .intake import IntakeMaterial
from .models import VaultAccount, VaultAttachment, VaultItem

KEY_SAMPLE = 'AAAAAAAAAAAAAAAAAAAAAA=='
NONCE_SAMPLE = 'AAAAAAAAAAAAAAAA'
BOX_SAMPLE = {'n': NONCE_SAMPLE, 'ct': 'AAAAAAAAAAAAAAAAAAAAAA=='}
Key = Annotated[str, StringConstraints(min_length=16, max_length=64)]
Nonce = Annotated[str, StringConstraints(min_length=16, max_length=64)]


class CipherBox(Input):
    n: Nonce = Field(description='AES-GCM 12 字节随机数，Base64 编码。', examples=[NONCE_SAMPLE])
    ct: str = Field(min_length=24, max_length=routes._attachment_cipher_limit(routes.ATTACHMENT_MAX_BYTES),
                    description='AES-GCM 密文与标签，Base64 编码。', examples=[BOX_SAMPLE['ct']])

    @model_validator(mode='after')
    def validate_cipher(self):
        try:
            if len(b64decode(self.n, validate=True)) != 12 or len(b64decode(self.ct, validate=True)) < 16:
                raise ValueError('AES-GCM 密文盒长度无效')
        except binascii.Error:
            raise ValueError('AES-GCM 密文盒需要 Base64 编码') from None
        return self


class EntryBox(CipherBox):
    ct: str = Field(min_length=24, max_length=routes._BOX_CT_MAX,
                    description='条目或目录的 Base64 密文与 GCM 标签。', examples=[BOX_SAMPLE['ct']])


class KeyedWrite(Write):
    expected_key: Key = Field(description='最近获取的密码库 KDF 盐，用于检查密钥版本。', examples=[KEY_SAMPLE])


class EntryId(Input):
    item_id: IntId = Field(description='密码库条目编号。', examples=[1])


class CipherEntries(Paged):
    trashed: bool = Field(default=False, description='true 取回收站，false 取正常条目。', examples=[False])
    page_size: int = Field(default=10, ge=1, le=10, description='每页密文条目数，最多 10。', examples=[10])


class EntrySave(KeyedWrite):
    item_id: IntId | None = Field(default=None, description='编辑时指定条目 ID，省略时创建。', examples=[1])
    expected_item_nonce: Nonce | None = Field(default=None, description='编辑时需提供原条目 nonce。', examples=[NONCE_SAMPLE])
    expected_group_nonce: Nonce | None = Field(default=None, description='涉及分组时提供原目录 nonce，首次目录传 null。', examples=[NONCE_SAMPLE])
    expected_category_nonce: Nonce | None = Field(default=None, description='涉及类别时提供原目录 nonce，首次目录传 null。', examples=[NONCE_SAMPLE])
    blob: EntryBox = Field(description='客户端加密后的整条账号。', examples=[BOX_SAMPLE])
    favorite: bool | None = Field(default=None, description='填写时更新收藏。', examples=[True])
    password_updated_at: AwareDatetime | None = Field(default=None, description='填写时更新改密时间。', examples=['2026-11-29T08:00:00Z'])

    @model_validator(mode='after')
    def require_revision_on_edit(self):
        if (self.item_id is None) != (self.expected_item_nonce is None):
            raise ValueError('编辑时必须提供原条目 nonce，创建时省略')
        return self


class CatalogSave(KeyedWrite):
    expected_nonce: Nonce | None = Field(description='原目录 nonce，首次保存传 null。', examples=[None])
    blob: EntryBox = Field(description='客户端加密后的完整目录。', examples=[BOX_SAMPLE])


class CategoryCatalogSave(CatalogSave):
    expected_items: list[tuple[IntId, Nonce]] | None = Field(default=None,
        description='删除类别时传入预览时所有条目（含回收站）的 [ID, nonce] 版本清单。',
        examples=[[[1, NONCE_SAMPLE]]])


class EntryMutation(KeyedWrite):
    item_id: IntId = Field(description='要处理的密码库条目编号。', examples=[1])
    expected_item_nonce: Nonce = Field(description='刚读取的条目版本。', examples=[NONCE_SAMPLE])


class AttachmentId(Input):
    attachment_id: IntId = Field(description='安全附件编号。', examples=[1])


class AttachmentAdd(EntryMutation):
    size: int = Field(strict=True, ge=0, le=routes.ATTACHMENT_MAX_BYTES,
                      description='附件原始大小，单位字节。', examples=[64])
    blob: CipherBox = Field(description='在客户端加密文件名、MIME 与内容后的密文。', examples=[BOX_SAMPLE])


class AttachmentDelete(EntryMutation, AttachmentId):
    pass


class KdfFile(Input):
    t: int = Field(ge=1)
    m: int = Field(ge=8192)
    p: int = Field(ge=1)


class AccountFile(Input):
    id: IntId | None = None
    created_at: datetime | None = None
    kdf_algo: Literal['argon2id'] = 'argon2id'
    kdf_params: KdfFile
    kdf_salt: Key
    wrapped_vault_key: EntryBox
    group_catalog: EntryBox | None = None
    category_catalog: EntryBox | None = None
    intake_key: IntakeMaterial | None = None


class EntryFile(Input):
    id: IntId | None = None
    blob: EntryBox
    favorite: bool = False
    last_used_at: datetime | None = None
    password_updated_at: datetime | None = None
    deleted_at: datetime | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None


class AttachmentFile(Input):
    id: IntId | None = None
    item_id: IntId
    size: int = Field(strict=True, ge=0, le=routes.ATTACHMENT_MAX_BYTES)
    blob: CipherBox
    created_at: datetime | None = None


class BackupFile(Input):
    format: Literal['doublog-vault-backup', 'doublog-vault-backdown']
    version: Literal[1, 2]
    account: AccountFile
    items: list[EntryFile]
    attachments: list[AttachmentFile] = Field(default_factory=list)
    exported_at: datetime | None = None


class BackupRestore(Write):
    expected_snapshot: str | None = Field(pattern=r'^[0-9a-f]{64}$', description='当前库的备份版本；尚未初始化时为 null。', examples=[None])
    backup: BackupFile = Field(description='经过本机解密验证的加密备份文件内容。', examples=[{
        'format': 'doublog-vault-backup', 'version': 2, 'account': {
            'kdf_params': {'t': 2, 'm': 32768, 'p': 1}, 'kdf_salt': KEY_SAMPLE, 'wrapped_vault_key': BOX_SAMPLE,
        }, 'items': [], 'attachments': [],
    }])


def _account():
    return db.session.scalar(select(VaultAccount).limit(1))


def _entry(item_id, *, lock=False):
    item = db.session.get(VaultItem, item_id, with_for_update=lock)
    if item is None:
        raise HTTPException(404, '条目不存在')
    return item


def _check_context(args):
    context = args.model_dump(include={'expected_key', 'expected_group_nonce', 'expected_category_nonce'}, exclude_unset=True)
    error = routes._check_item_context(context)
    if error is not None:
        response_data(error)


def _check_entry(item, expected_nonce, *, trashed=None):
    if orjson.loads(item.blob)['n'] != expected_nonce:
        raise HTTPException(409, '条目已修改，请重新读取')
    if trashed is not None and (item.deleted_at is not None) != trashed:
        raise HTTPException(409, '条目已移入或移出回收站，请重新读取')


def _entry_ack(item):
    return {'id': item.id, 'nonce': orjson.loads(item.blob)['n']}


def get_vault_sync_material(args):
    """读取主密码包裹材料和目录密文，由具备主密码的客户端在本机解锁。"""
    account = _account()
    if account is None:
        raise HTTPException(404, 'Vault 未初始化')
    data = account.to_dict()
    return {key: data.get(key) for key in ('kdf_algo', 'kdf_params', 'kdf_salt', 'wrapped_vault_key',
                                          'group_catalog', 'category_catalog', 'intake_key')}


def list_vault_cipher_entries(args):
    """分页同步条目密文、收藏和最近使用时间，供本机解密、检索和分析。"""
    condition = VaultItem.deleted_at.is_not(None) if args.trashed else VaultItem.deleted_at.is_(None)
    page = page_rows(select(*routes._ITEM_COLS).where(condition).order_by(VaultItem.id), args)
    for item in page['items']:
        item['blob'] = orjson.loads(item['blob'])
    return page


def get_vault_cipher_entry(args):
    """读取单条账号密文和版本，包括回收站中的条目。"""
    return _entry(args.item_id).to_dict()


def save_vault_entry(args):
    """保存客户端加密后的账号。省略条目编号即新增，编辑需当前版本。"""
    routes._lock_item_write(sqlite_write_started=True)
    _check_context(args)
    data = args.model_dump(mode='json', exclude_unset=True)
    if data.get('favorite') is None:
        data.pop('favorite', None)
    if args.item_id is None:
        return _entry_ack(routes.create_entry_record(data))
    item = _entry(args.item_id, lock=True)
    _check_entry(item, args.expected_item_nonce, trashed=False)
    current = orjson.loads(item.blob)
    if current != data['blob'] and current['n'] == data['blob']['n']:
        raise HTTPException(400, '编辑后的密文需要新的随机数')
    routes.replace_entry_record(item, data)
    return _entry_ack(item)


def save_vault_group_catalog(args):
    """写入分组目录密文，可用于新增、改名和删除分组。"""
    routes._lock_bulk_write(sqlite_write_started=True)
    result = response_data(routes.replace_group_catalog(args.expected_key, args.expected_nonce, args.blob.model_dump()))
    return {'nonce': result['group_catalog']['n']}


def save_vault_category_catalog(args):
    """写入自定义类别目录密文，可用于新增、改名和删除类别。"""
    routes._lock_bulk_write(sqlite_write_started=True)
    if args.expected_items is not None and not routes.item_versions_match(args.expected_items):
        raise HTTPException(409, '账号列表已变化，请重新确认类别归属')
    result = response_data(routes.replace_category_catalog(args.expected_key, args.expected_nonce, args.blob.model_dump()))
    return {'nonce': result['category_catalog']['n']}


def purge_vault_entry(args):
    """永久删除一个已在回收站的账号及其附件。"""
    routes._lock_item_write(sqlite_write_started=True)
    _check_context(args)
    item = _entry(args.item_id, lock=True)
    _check_entry(item, args.expected_item_nonce, trashed=True)
    routes.purge_entry_record(item)
    return {'id': item.id, 'attachments_purged': True}


def list_vault_attachments(args):
    """查看一个账号的附件 ID、大小和上传时间。"""
    _entry(args.item_id)
    rows = db.session.execute(select(VaultAttachment.id, VaultAttachment.size, VaultAttachment.created_at)
                              .where(VaultAttachment.item_id == args.item_id).order_by(VaultAttachment.id))
    return {'items': [dict(row) for row in rows.mappings()]}


def get_vault_attachment(args):
    """取得单个安全附件的密文，文件内容在客户端解密。"""
    attachment = db.session.get(VaultAttachment, args.attachment_id)
    if attachment is None:
        raise HTTPException(404, '附件不存在')
    return attachment.to_dict()


def add_vault_attachment(args):
    """为正常条目保存来自客户端的加密附件。"""
    routes._lock_item_write(sqlite_write_started=True)
    _check_context(args)
    item = _entry(args.item_id, lock=True)
    _check_entry(item, args.expected_item_nonce, trashed=False)
    if len(args.blob.ct) > routes._attachment_cipher_limit(args.size):
        raise HTTPException(413, '附件密文超过上限')
    attachment = routes.create_attachment_record(item.id, args.blob.model_dump(), args.size)
    db.session.flush()
    return {'id': attachment.id, 'item_id': item.id, 'size': attachment.size}


def delete_vault_attachment(args):
    """删除指定账号下的一个安全附件。"""
    routes._lock_item_write(sqlite_write_started=True)
    _check_context(args)
    item = _entry(args.item_id, lock=True)
    _check_entry(item, args.expected_item_nonce, trashed=False)
    attachment = db.session.get(VaultAttachment, args.attachment_id, with_for_update=True)
    if attachment is None or attachment.item_id != item.id:
        raise HTTPException(404, '附件不存在')
    db.session.delete(attachment)
    routes._audit('attachment_removed', item.id)
    return {'id': attachment.id, 'item_id': item.id}


def export_vault_backup(args, token_id):
    """生成一致的加密备份，包括有效账号、回收站、附件和目录。"""
    snapshot = response_data(routes.export_backup_response())
    backup_version = fingerprint({key: value for key, value in snapshot.items() if key != 'exported_at'})
    return {'backup': snapshot, 'snapshot': backup_version}


def restore_vault_backup(args):
    """事务恢复整个加密密码库，仅在目标库与备份校验时的版本一致时替换。"""
    prepared = routes._prepare_backup(args.backup.model_dump(mode='json'))
    routes._lock_bulk_write(sqlite_write_started=True)
    current = routes.backup_snapshot()
    if (fingerprint(current) if current is not None else None) != args.expected_snapshot:
        raise HTTPException(409, '目标库已变更，请重新预览备份')
    return routes.restore_backup_records(*prepared, _account())


class ReadData(CipherEntries):
    action: Literal['unlock', 'list', 'get'] = Field(
        description='unlock 读取包裹材料，list 分页同步，get 读取一条密文。', examples=['list'])
    item_id: IntId | None = Field(default=None, description='get 需要条目 ID。', examples=[1])


class SaveData(EntrySave):
    action: Literal['entry', 'group', 'category'] = Field(
        description='选择保存整条账号、分组目录或自定义类别目录。', examples=['entry'])
    expected_nonce: Nonce | None = Field(default=None, description='目录操作必传旧 nonce，首次传 null。', examples=[None])
    expected_items: list[tuple[IntId, Nonce]] | None = CategoryCatalogSave.model_fields['expected_items']


class Attachments(Input):
    action: Literal['list', 'get', 'add', 'delete'] = Field(
        description='列出、下载、添加或删除附件。', examples=['list'])
    item_id: IntId | None = Field(default=None, description='列出、添加和删除时提供条目 ID。', examples=[1])
    attachment_id: IntId | None = Field(default=None, description='下载或删除时的附件 ID。', examples=[1])
    expected_key: Key | None = Field(default=None, description='添加或删除时的密码库版本。', examples=[KEY_SAMPLE])
    expected_item_nonce: Nonce | None = Field(default=None, description='添加或删除时的条目版本。', examples=[NONCE_SAMPLE])
    mutation_id: str | None = Field(default=None, description='添加或删除时用于重试去重的唯一操作编号。', examples=['attach-op-001'])
    size: int | None = Field(default=None, strict=True, description='添加时的文件原始字节数。', examples=[64])
    blob: CipherBox | None = Field(default=None, description='添加时的附件密文。', examples=[BOX_SAMPLE])


class Backup(Input):
    action: Literal['export', 'restore'] = Field(description='导出或恢复整库加密备份。', examples=['export'])
    expected_snapshot: str | None = Field(default=None, description='恢复时必传目标库的导出版本，未初始化时传 null。', examples=[None])
    backup: BackupFile | None = Field(default=None, description='恢复时提供要替换的整库加密备份。',
                                    examples=BackupRestore.model_fields['backup'].examples)
    mutation_id: str | None = Field(default=None, description='恢复时用于重试去重的唯一操作编号。', examples=['restore-op-001'])


def _operation(inputs, handler, *, write=False, existing=False):
    if not write:
        return read_tool('', '', inputs, handler)
    factory = existing_write_tool if existing else write_tool
    return factory('', '', inputs, handler)


def _execute_action(args, actions, token_id=None, name=None):
    operation = actions[args.action]
    payload = args.model_dump(exclude_unset=True, exclude={'action'})
    parsed = operation.inputs.model_validate(payload)
    if operation.read_only:
        return to_jsonable_python(operation.handler(parsed))
    return operation.handler(parsed, token_id, f'{name}/{args.action}')


def _grouped_tool(title, group, description, inputs, actions):
    def execute(args, token_id, name):
        return _execute_action(args, actions, token_id, name)

    execute.__doc__ = description
    return McpTool(title, group, inputs, execute, read_only=False)


_READ_DATA = {
    'unlock': _operation(Input, get_vault_sync_material),
    'list': _operation(CipherEntries, list_vault_cipher_entries),
    'get': _operation(EntryId, get_vault_cipher_entry),
}


def read_vault_data(args):
    """读取本地解锁材料、分页同步账号密文，或读取一条账号密文。"""
    return _execute_action(args, _READ_DATA)


READ_DATA_TOOL = read_tool('读取解锁材料或账号密文', '密文同步', ReadData, read_vault_data)

WRITES = {
    'save_vault_data': _grouped_tool('保存账号或加密目录', '条目管理', '新建或更新账号，也可保存分组和分类目录。输入为客户端密文。', SaveData, {
        'entry': _operation(EntrySave, save_vault_entry, write=True),
        'group': _operation(CatalogSave, save_vault_group_catalog, write=True),
        'category': _operation(CategoryCatalogSave, save_vault_category_catalog, write=True),
    }),
    'manage_vault_attachments': _grouped_tool('管理安全附件', '安全附件', '列出、读取、添加或删除安全附件。', Attachments, {
        'list': _operation(EntryId, list_vault_attachments),
        'get': _operation(AttachmentId, get_vault_attachment),
        'add': _operation(AttachmentAdd, add_vault_attachment, write=True),
        'delete': _operation(AttachmentDelete, delete_vault_attachment, write=True),
    }),
    'manage_vault_backup': _grouped_tool('管理加密备份', '备份与恢复', '导出或校验版本后恢复整库加密备份。', Backup, {
        'export': _operation(Input, export_vault_backup, write=True, existing=True),
        'restore': _operation(BackupRestore, restore_vault_backup, write=True),
    }),
}
