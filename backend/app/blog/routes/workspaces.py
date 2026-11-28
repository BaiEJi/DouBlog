"""HTTP routes and shared knowledge base operations."""
from fastapi import APIRouter, Depends, Request
from sqlalchemy import func, update

from app.blog.models import Post, Workspace
from app.blog.services.audit import log_action, request_ip
from app.blog.services.tree_order import ROOT_ID
from app.db import db, run_db
from app.shared.auth import require_basic
from app.shared.response import api_response

router = APIRouter(prefix='/api/workspaces', dependencies=[Depends(require_basic)])


async def _json_body(request: Request) -> dict:
    try:
        data = await request.json()
    except Exception:  # noqa: BLE001
        return {}
    return data if isinstance(data, dict) else {}


def list_workspace_data():
    counts = dict(db.session.query(Post.workspace_id, func.count(Post.id))
                  .filter(Post.id != ROOT_ID).group_by(Post.workspace_id).all())
    workspaces = db.session.query(Workspace).order_by(Workspace.id.asc()).all()
    return [workspace.to_dict(post_count=counts.get(workspace.id, 0)) for workspace in workspaces]


@router.get('')
async def list_workspaces():
    return await run_db(lambda: api_response(list_workspace_data()))


def create_workspace_data(data, ip, *, commit=True):
    name = (data.get('name') or '').strip()
    if not name:
        return api_response(None, 400, '知识库名称不能为空')

    if db.session.query(Workspace).filter(Workspace.name == name).first():
        return api_response(None, 400, '同名知识库已存在')

    ws = Workspace(name=name, description=(data.get('description') or '').strip() or None)
    db.session.add(ws)
    log_action('create', 'workspace', None, {'name': name}, ip_address=ip)
    if commit:
        db.session.commit()
    else:
        db.session.flush()
    return api_response(ws.to_dict(post_count=0), 201, '创建成功')


@router.post('')
async def create_workspace(request: Request):
    return await run_db(create_workspace_data, await _json_body(request), request_ip(request))


def update_workspace_data(workspace_id, data, ip, *, commit=True):
    session = db.session
    # Serialize metadata changes with ordering and deletion on the same workspace.
    session.execute(update(Workspace).where(Workspace.id == workspace_id)
                    .values(revision=Workspace.revision, updated_at=Workspace.updated_at)
                    .execution_options(synchronize_session=False))
    ws = session.get(Workspace, workspace_id, populate_existing=True)
    if ws is None:
        return api_response(None, 404, '知识库不存在')

    revision = data.get('revision', ws.revision)
    if isinstance(revision, bool) or not isinstance(revision, int):
        return api_response(None, 400, 'revision 必须为整数')
    if revision != ws.revision:
        return api_response(None, 409, '知识库已被修改，请读取最新版本后重试')

    if 'name' in data:
        name = (data.get('name') or '').strip()
        if not name:
            return api_response(None, 400, '知识库名称不能为空')
        if session.query(Workspace).filter(Workspace.name == name, Workspace.id != workspace_id).first():
            return api_response(None, 400, '同名知识库已存在')
        ws.name = name
    if 'description' in data:
        ws.description = (data.get('description') or '').strip() or None

    ws.revision += 1
    log_action('update', 'workspace', workspace_id, {'fields': list(data.keys())}, ip_address=ip)
    if commit:
        session.commit()
    else:
        session.flush()
    return api_response(ws.to_dict(), 200, '更新成功')


@router.put('/{workspace_id}')
async def update_workspace(workspace_id: int, request: Request):
    return await run_db(update_workspace_data, workspace_id, await _json_body(request), request_ip(request))


def delete_workspace_data(workspace_id, ip, *, revision=None, commit=True):
    from app.mindmap.models import MindMap
    from app.mindmap.services import lock_resource_deletion

    session = db.session
    lock_resource_deletion(Workspace, [workspace_id])
    ws = session.get(Workspace, workspace_id, populate_existing=True)
    if ws is None:
        return api_response(None, 404, '知识库不存在')
    if ws.system_key is not None:
        return api_response(None, 403, '系统知识库不能删除')
    if revision is not None and revision != ws.revision:
        return api_response(None, 409, '知识库已被修改，请读取最新版本后重试')

    post_count = session.query(func.count(Post.id)).filter(
        Post.workspace_id == workspace_id, Post.id != ROOT_ID
    ).scalar() or 0
    if post_count:
        return api_response(None, 400, f'知识库下仍有 {post_count} 篇文章，请先删除或移动后再删除')
    map_count = session.query(func.count(MindMap.id)).filter(
        MindMap.workspace_id == workspace_id, MindMap.deleted.is_(False)
    ).scalar() or 0
    if map_count:
        return api_response(None, 400, f'知识库下仍有 {map_count} 张思维导图，请先删除或移动后再删除')
    if (session.query(func.count(Workspace.id)).scalar() or 0) <= 1:
        return api_response(None, 400, '至少保留一个知识库')

    # Deleted maps retain history, but must not retain a live workspace FK.
    session.query(MindMap).filter(
        MindMap.workspace_id == workspace_id, MindMap.deleted.is_(True)
    ).update({'workspace_id': None}, synchronize_session=False)
    session.delete(ws)
    log_action('delete', 'workspace', workspace_id, {'name': ws.name}, ip_address=ip)
    if commit:
        session.commit()
    return api_response(None, 200, '删除成功')


@router.delete('/{workspace_id}')
async def delete_workspace(workspace_id: int, request: Request):
    return await run_db(delete_workspace_data, workspace_id, request_ip(request))
