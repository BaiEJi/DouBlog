"""Curated search and content retrieval across the knowledge module."""
from dataclasses import replace
from typing import Literal

from fastapi import HTTPException
from pydantic import Field, StrictBool
from sqlalchemy import func, select

from app.db import db
from app.shared.mcp_read import Input, IntId, Paged, Search, TextId, one_row, page_rows, read_provider, read_tool
from app.shared.mcp_write import ContentText, Write, add_writes, existing_write_tool, response_data, scoped_mutation, write_tool
from .assets import routes as asset_routes
from .assets.models import AssetItem
from .bookmarks import services as bookmark_service
from .bookmarks.models import BookmarkItem
from .bookmarks.schemas import ItemCreate, ItemUpdate
from .diary import routes as diary_routes
from .diary.models import Diary, DiaryJournal
from .models import Post, Workspace
from .routes.posts import _delete_post, _update_post, create_post_data, load_workspace_tree, reorder_articles_data
from .routes.workspaces import create_workspace_data, delete_workspace_data, list_workspace_data, update_workspace_data
from .services.agent_handbook import GUIDE_KEY, HANDBOOK_KEY

Kind = Literal['post', 'diary', 'bookmark', 'asset']
KIND_DESCRIPTION = '资料类型，分别对应知识库文章、日记、书签和资产。'
READ_CHUNK_SIZE = 8000


class KnowledgeSearch(Search):
    kind: Kind = Field(default='post', description=KIND_DESCRIPTION, examples=['post'])
    workspace_id: IntId | None = Field(default=None, description='仅对文章生效，限定知识库 ID。', examples=[1])


class KnowledgeRead(Input):
    kind: Kind = Field(description=KIND_DESCRIPTION, examples=['post'])
    id: IntId | TextId = Field(description='资料 ID，从搜索结果中获取。书签 ID 是字符串，其余是整数。',
                               examples=[1, '018f1531-0000-7000-8000-000000000001'])
    offset: int = Field(default=0, ge=0, le=2147483646, description='从第几个字符开始读取正文，从 0 开始。', examples=[0])


class ArticlesRead(Input):
    ids: list[IntId] = Field(min_length=1, max_length=50,
                             description='要查看的文章 ID，最多 50 个。重复 ID 只返回一次。', examples=[[18, 45, 118]])
    max_chars: int = Field(default=READ_CHUNK_SIZE, ge=1, le=READ_CHUNK_SIZE,
                           description='每篇最多读取的正文字符数，默认 8000。', examples=[8000, 2000])


class WorkspaceTree(Input):
    workspace_id: IntId = Field(description='要查看文章树的知识库 ID。', examples=[3])


def _query(kind):
    if kind == 'post':
        return (Post.id, Post.title,
                select(Post.id, Post.title, Post.summary, Post.workspace_id, Workspace.name.label('workspace_name'),
                       Post.status, Post.revision, Post.updated_at, Post.parent_id,
                       Post.system_key.is_not(None).label('protected')).outerjoin(Workspace, Post.workspace_id == Workspace.id)
                .where(Post.id > 0), Post.content, Post.updated_at)
    if kind == 'diary':
        return (Diary.id, Diary.content,
                select(Diary.id, Diary.entry_date, Diary.journal_id, Diary.kind, Diary.word_count, Diary.revision, Diary.updated_at)
                .where(Diary.deleted_at.is_(None), Diary.archived_at.is_(None)), Diary.content, Diary.entry_date)
    if kind == 'bookmark':
        return (BookmarkItem.id, BookmarkItem.title,
                select(BookmarkItem.id, BookmarkItem.title, BookmarkItem.url, BookmarkItem.description,
                       BookmarkItem.status, BookmarkItem.updated_at).where(BookmarkItem.deleted_at.is_(None)),
                BookmarkItem.snapshot_md, BookmarkItem.updated_at)
    return (AssetItem.id, AssetItem.title,
            select(AssetItem.id, AssetItem.title, AssetItem.summary, AssetItem.kind, AssetItem.status, AssetItem.version, AssetItem.updated_at)
            .where(AssetItem.status == 'active'), AssetItem.content, AssetItem.updated_at)


def search_knowledge(args):
    """按资料类型分页检索，文章可按知识库筛选，日记按正文关键词匹配。"""
    id_column, searchable, query, _, order = _query(args.kind)
    if args.workspace_id is not None and args.kind == 'post':
        query = query.where(Post.workspace_id == args.workspace_id)
    if args.keyword:
        query = query.where(searchable.icontains(args.keyword, autoescape=True))
    return {'kind': args.kind, **page_rows(query.order_by(order.desc(), id_column.desc()), args)}


def read_knowledge(args):
    """读取单条资料和最多 8000 个正文字符，返回可供继续读取的正文偏移量。"""
    if args.kind == 'bookmark' and not isinstance(args.id, str):
        raise HTTPException(400, '书签 ID 必须为字符串')
    if args.kind != 'bookmark' and not isinstance(args.id, int):
        raise HTTPException(400, '资料 ID 必须为整数')
    id_column, _, query, content, _ = _query(args.kind)
    chunk_size = READ_CHUNK_SIZE
    query = query.add_columns(func.substr(content, args.offset + 1, chunk_size + 1).label('content'))
    result = one_row(query.where(id_column == args.id), '资料不存在')
    body = result.pop('content') or ''
    return {'kind': args.kind, 'item': result, 'content': body[:chunk_size],
            'next_offset': args.offset + chunk_size if len(body) > chunk_size else None}


def read_knowledge_batch(args):
    """批量读取最多 50 篇文章，按输入顺序返回正文和版本，缺失 ID 单独列出。"""
    ids = list(dict.fromkeys(args.ids))
    id_column, _, query, content, _ = _query('post')
    query = query.add_columns(func.substr(content, 1, args.max_chars + 1).label('content'))
    rows = {row['id']: dict(row) for row in db.session.execute(query.where(id_column.in_(ids))).mappings()}
    items = []
    missing_ids = []
    for article_id in ids:
        item = rows.get(article_id)
        if item is None:
            missing_ids.append(article_id)
            continue
        body = item['content'] or ''
        item['content'] = body[:args.max_chars]
        item['next_offset'] = args.max_chars if len(body) > args.max_chars else None
        items.append(item)
    return {'items': items, 'missing_ids': missing_ids}


def get_agent_handbook(_args):
    """直接读取启动时初始化的 Agent 手册，返回语法指南的 Markdown 原文。"""
    workspace = db.session.scalar(select(Workspace).where(Workspace.system_key == HANDBOOK_KEY))
    guide = db.session.scalar(select(Post).where(Post.system_key == GUIDE_KEY, Post.workspace_id == workspace.id)) if workspace else None
    if guide is None:
        raise HTTPException(404, 'Agent 手册尚未初始化')
    return {'workspace': workspace.to_dict(), 'article': guide.to_dict(include_content=False), 'content': guide.content}


def list_workspaces(_args):
    """列出所有知识库的 ID、名称、文章数、版本与删除保护状态。"""
    return {'items': list_workspace_data()}


def get_workspace_tree(args):
    """按显示顺序查看同库文章的层级、ID 和版本。根排序使用返回的知识库版本。"""
    workspace, tree = load_workspace_tree(args.workspace_id)
    if workspace is None:
        raise HTTPException(404, '知识库不存在')

    def item(node):
        result = {key: node[key] for key in ('id', 'title', 'name', 'status', 'level', 'revision', 'protected')}
        result['children'] = [item(child) for child in node['children']]
        return result

    return {'workspace': workspace.to_dict(), 'tree': [item(node) for node in tree]}


def list_diary_journals(args):
    """查询可用于新建日记的日记本及其 ID。"""
    query = select(DiaryJournal.id, DiaryJournal.name, DiaryJournal.emoji).order_by(DiaryJournal.sort, DiaryJournal.id)
    return page_rows(query, args)


mcp_provider = read_provider('博客 · 知识库', 'blog', '检索知识库文章、日记、书签或资产。', {
    'get_agent_handbook': read_tool('读取 Agent 手册', '知识库读取', Input, get_agent_handbook),
    'list_workspaces': read_tool('列出知识库', '知识库读取', Input, list_workspaces),
    'get_workspace_tree': read_tool('读取知识库文章树', '知识库读取', WorkspaceTree, get_workspace_tree),
    'search_knowledge': read_tool('搜索资料', '资料检索与读取', KnowledgeSearch, search_knowledge),
    'read_knowledge': read_tool('读取单条资料', '资料检索与读取', KnowledgeRead, read_knowledge),
    'read_knowledge_batch': read_tool('批量读取文章', '资料检索与读取', ArticlesRead, read_knowledge_batch),
    'list_diary_journals': read_tool('列出日记本', '资料检索与读取', Paged, list_diary_journals),
})


class ArticleSave(Write):
    id: IntId | None = Field(default=None, description='编辑时填写文章 ID，省略则新建。', examples=[1])
    revision: IntId | None = Field(default=None, description='编辑时填写查询返回的文章版本。', examples=[1])
    workspace_id: IntId | None = Field(default=None, description='新建时指定知识库，省略使用默认知识库。', examples=[1])
    name: str | None = Field(default=None, max_length=100, description='用于 URL 的英文标识，新建必填。', examples=['project-plan'])
    title: str | None = Field(default=None, min_length=1, max_length=200, description='文章标题，新建必填。', examples=['项目规划'])
    content: ContentText | None = Field(default=None, max_length=200000, description='文章 Markdown 正文。', examples=['## 项目目标'])
    summary: str | None = Field(default=None, max_length=2000, description='简短摘要。', examples=['本周交付范围'])
    parent_id: int | None = Field(default=None, ge=0, le=2147483647,
                                  description='父文章 ID。0 表示顶级，编辑时省略则保留原层级。', examples=[0, 23])
    status: Literal['draft', 'published', 'archived'] | None = Field(
        default=None, description='文章状态。新建时省略为草稿，编辑时省略保留原状态。', examples=['published'])


class ArticleDelete(Write):
    id: IntId = Field(description='要删除的文章 ID。', examples=[24])
    revision: IntId = Field(description='文章的当前版本。', examples=[2])
    recursive: StrictBool = Field(default=False, description='是否删除全部子孙文章。有子文章时须显式设为 true。', examples=[False])


class WorkspaceSave(Write):
    id: IntId | None = Field(default=None, description='编辑时填写知识库 ID，省略则新建。', examples=[3])
    revision: IntId | None = Field(default=None, description='编辑时填写当前知识库版本。', examples=[2])
    name: str | None = Field(default=None, min_length=1, max_length=100, description='知识库名称，新建必填。', examples=['项目文档'])
    description: str | None = Field(default=None, max_length=500, description='知识库简介，空字符串可清除。', examples=['项目计划与记录'])


class WorkspaceDelete(Write):
    id: IntId = Field(description='待删除的空知识库 ID。', examples=[3])
    revision: IntId = Field(description='知识库的当前版本。', examples=[2])


class ArticleReorder(Write):
    workspace_id: IntId = Field(description='所属知识库 ID。', examples=[3])
    parent_id: int = Field(default=0, ge=0, le=2147483647, description='父文章 ID，0 表示知识库顶级。', examples=[0, 23])
    revision: IntId = Field(description='顶级使用知识库版本，子级使用父文章版本。', examples=[2])
    children_order: list[IntId] = Field(description='按目标顺序提交所有同级文章 ID。', examples=[[26, 24, 25]])


class DiarySave(Write):
    id: IntId | None = Field(default=None, description='日记 ID，省略则新建。', examples=[1])
    revision: IntId | None = Field(default=None, description='编辑时需要查询返回的日记版本。', examples=[1])
    entry_date: str | None = Field(default=None, pattern=r'^\d{4}-\d{2}-\d{2}$', description='日记日期，新建必填。', examples=['2026-11-28'])
    content: ContentText = Field(min_length=1, max_length=100000, description='日记 Markdown 正文。', examples=['今天完成了版本验收。'])
    journal_id: IntId | None = Field(default=None, description='新建日记时填写日记本 ID，可通过日记本查询获得。', examples=[1])


class BookmarkSave(Write):
    id: TextId | None = Field(default=None, description='书签 ID，省略则新建。', examples=['018f1531-0000-7000-8000-000000000001'])
    url: str | None = Field(default=None, min_length=1, max_length=2048, description='书签链接，新建必填。', examples=['https://example.com/guide'])
    title: str | None = Field(default=None, min_length=1, max_length=512, description='书签名称。', examples=['开发文档'])
    note: str | None = Field(default=None, max_length=10000, description='附加备注。', examples=['部署章节供团队查阅'])
    starred: bool | None = Field(default=None, description='是否加星。', examples=[True])


class AssetSave(Write):
    id: IntId | None = Field(default=None, description='资产 ID，省略则新建。', examples=[1])
    kind: Literal['prompt', 'skill'] | None = Field(default=None, description='新建资产时的类型。', examples=['prompt'])
    title: str | None = Field(default=None, min_length=1, max_length=200, description='资产标题，新建必填。', examples=['周报模板'])
    content: ContentText | None = Field(default=None, max_length=100000, description='资产正文，新建必填。', examples=['整理 {{本周进展}}。'])
    summary: str | None = Field(default=None, max_length=2000, description='资产的简短说明。', examples=['项目周报提纲'])


def _body(args):
    return args.model_dump(mode='json', exclude={'id', 'mutation_id'}, exclude_unset=True, exclude_none=True)


def save_article(args):
    """新建或编辑文章，可指定父文章和发布状态。"""
    body = _body(args)
    if args.id is None:
        body.setdefault('status', 'draft')
        return response_data(create_post_data(body, None, commit=False))
    if args.revision is None:
        raise HTTPException(400, '编辑文章必须提供 revision')
    post = db.session.get(Post, args.id)
    if post is None:
        raise HTTPException(404, '文章不存在')
    if args.workspace_id is not None and args.workspace_id != post.workspace_id:
        raise HTTPException(400, '不能跨知识库移动文章')
    return response_data(_update_post(db.session, post, body, None, commit=False))


def delete_article(args):
    """按版本删除文章，包含子文章时须显式请求递归删除。"""
    post = db.session.get(Post, args.id)
    if post is None:
        raise HTTPException(404, '文章不存在')
    response_data(_delete_post(db.session, post, args.recursive, None, 'mcp', revision=args.revision,
                              require_leaf=True, commit=False))
    return {'id': args.id, 'deleted': True}


def save_workspace(args):
    """新建知识库，或按版本编辑名称及简介。"""
    body = _body(args)
    if args.id is None:
        return response_data(create_workspace_data(body, None, commit=False))
    if args.revision is None:
        raise HTTPException(400, '编辑知识库必须提供 revision')
    return response_data(update_workspace_data(args.id, body, None, commit=False))


def delete_workspace(args):
    """按版本删除空的普通知识库。"""
    response_data(delete_workspace_data(args.id, None, revision=args.revision, commit=False))
    return {'id': args.id, 'deleted': True}


def reorder_articles(args):
    """更新顶级或指定父文章下的完整同级顺序。"""
    return response_data(reorder_articles_data(args.model_dump(exclude={'mutation_id'}), commit=False))


def save_diary(args, token_id):
    """新建日记，或按版本替换已有日记的正文。"""
    body = _body(args)
    body['mutation_id'] = scoped_mutation(token_id, args.mutation_id)
    if args.id is None:
        result = response_data(diary_routes.save_new_entry(body))
    else:
        if args.revision is None:
            raise HTTPException(400, '编辑日记必须提供 revision')
        result = response_data(diary_routes.save_existing_entry(args.id, body))
    return {key: result[key] for key in ('id', 'entry_date', 'revision')}


def save_bookmark(args):
    """保存新书签，或更新链接、标题、备注和加星状态。"""
    body = _body(args)
    if args.id is None:
        if args.url is None:
            raise HTTPException(400, '新建书签必须提供 url')
        return bookmark_service.create_item(db.session, ItemCreate(**body), [])
    return bookmark_service.update_item(db.session, args.id, ItemUpdate(**body), None)


def save_asset(args):
    """创建文本资产，或编辑正文并保存版本快照。"""
    body = _body(args)
    if args.id is None:
        result = response_data(asset_routes.create_asset_data(body, commit=False))
    else:
        # Serialize competing edits while the existing versioning code runs.
        db.session.get(AssetItem, args.id, with_for_update=True)
        result = response_data(asset_routes.update_asset_data(args.id, body, commit=False))
    return {key: result[key] for key in ('id', 'title', 'kind', 'version')}


mcp_provider = add_writes(mcp_provider, {
    'save_article': write_tool('保存文章', '知识库写入', ArticleSave, save_article),
    'delete_article': write_tool('删除文章', '知识库写入', ArticleDelete, delete_article),
    'save_workspace': write_tool('保存知识库', '知识库写入', WorkspaceSave, save_workspace),
    'delete_workspace': write_tool('删除知识库', '知识库写入', WorkspaceDelete, delete_workspace),
    'reorder_articles': write_tool('重排同级文章', '知识库写入', ArticleReorder, reorder_articles),
    'save_diary': existing_write_tool('保存日记', '其他资料写入', DiarySave, save_diary),
    'save_bookmark': write_tool('保存书签', '其他资料写入', BookmarkSave, save_bookmark),
    'save_asset': write_tool('保存资产', '其他资料写入', AssetSave, save_asset),
})
mcp_provider = replace(mcp_provider, tool_aliases={'read_articles': 'read_knowledge_batch'})
