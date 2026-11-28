"""Agent handbook and the knowledge base MCP workflow."""
from fastapi.testclient import TestClient
from sqlalchemy import update
from sqlalchemy.orm import Session

from app.blog.models import Post, Workspace
from app.blog.services.migrations import ensure_migrations

ADMIN = '/api/confcenter/mcp/blog'


def _data(response):
    assert response.is_success, response.text
    return response.json()['data']


def test_startup_adopts_existing_handbook_and_retains_edits(app, client, auth_headers):
    workspaces = _data(client.get('/api/workspaces', headers=auth_headers))
    handbook = next(item for item in workspaces if item['protected'])
    assert handbook['name'] == 'Agent手册' and handbook['post_count'] == 1
    guide, = _data(client.get('/api/posts/tree', params={'workspace_id': handbook['id']}, headers=auth_headers))
    assert guide['title'] == '语法完全指南' and guide['protected']
    route = f"/api/posts/id/{guide['id']}"
    original = _data(client.get(route + '?no_view=1', headers=auth_headers))
    assert len(original['content']) < 8000
    assert all(term in original['content'] for term in ('sequenceDiagram', 'KaTeX', ':smile:'))

    _data(client.put(route, json={'revision': guide['revision'], 'content': '用户修改的手册正文'}, headers=auth_headers))
    with Session(app.state.engine) as session, session.begin():
        session.execute(update(Post).where(Post.id == guide['id']).values(system_key=None))
        session.execute(update(Workspace).where(Workspace.id == handbook['id']).values(system_key=None))
    ensure_migrations(app.state.engine)

    restored = _data(client.get(route + '?no_view=1', headers=auth_headers))
    assert restored['protected'] and restored['content'] == '用户修改的手册正文'
    _data(client.put(route, json={'title': '我的语法指南'}, headers=auth_headers))
    _data(client.put(f"/api/workspaces/{handbook['id']}", json={'name': '我的 Agent 手册'}, headers=auth_headers))
    ensure_migrations(app.state.engine)
    assert [item['id'] for item in _data(client.get('/api/workspaces', headers=auth_headers)) if item['protected']] == [handbook['id']]
    assert _data(client.get(route + '?no_view=1', headers=auth_headers))['title'] == '我的语法指南'


def test_http_blocks_handbook_deletion_even_through_an_ancestor(client, auth_headers):
    handbook = next(item for item in _data(client.get('/api/workspaces', headers=auth_headers)) if item['protected'])
    guide, = _data(client.get('/api/posts/tree', params={'workspace_id': handbook['id']}, headers=auth_headers))
    assert client.delete(f"/api/workspaces/{handbook['id']}", headers=auth_headers).status_code == 403
    assert client.delete(f"/api/posts/slug/{guide['name']}", headers=auth_headers).status_code == 403
    assert client.delete(f"/api/posts/id/{guide['id']}", headers=auth_headers).status_code == 403

    parent = _data(client.post('/api/posts', json={
        'title': '目录', 'name': 'handbook-parent', 'workspace_id': handbook['id'],
    }, headers=auth_headers))
    _data(client.put(f"/api/posts/id/{guide['id']}", json={'parent_id': parent['id']}, headers=auth_headers))
    result = client.delete(f"/api/posts/id/{parent['id']}?recursive=1", headers=auth_headers)
    assert result.status_code == 403
    tree = _data(client.get('/api/posts/tree', params={'workspace_id': handbook['id']}, headers=auth_headers))
    assert tree[0]['id'] == parent['id'] and tree[0]['children'][0]['id'] == guide['id']


def test_knowledge_tools_complete_the_create_order_and_delete_flow(app, auth_headers):
    names = (
        'get_agent_handbook', 'list_workspaces', 'get_workspace_tree', 'read_knowledge',
        'save_article', 'delete_article', 'save_workspace', 'delete_workspace', 'reorder_articles',
    )
    with TestClient(app) as client:
        for name in names:
            _data(client.put(f'{ADMIN}/tools/{name}', json={'enabled': True}, headers=auth_headers))
        bearer = _data(client.post(f'{ADMIN}/tokens', json={'name': '知识库 MCP 验收'}, headers=auth_headers))['token']
        headers = {'Authorization': f'Bearer {bearer}', 'Accept': 'application/json, text/event-stream'}

        def call(tool_name, params=None, *, error=None, **kwargs):
            response = client.post('/mcp/blog', headers=headers, json={
                'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                'params': {'name': tool_name, 'arguments': {**(params or {}), **kwargs}},
            })
            assert response.is_success, response.text
            result = response.json()['result']
            if error:
                assert result.get('isError') and error in str(result)
                return None
            assert not result.get('isError'), result
            return result['structuredContent']

        hand = call('get_agent_handbook')
        assert hand['workspace']['protected'] and hand['article']['protected']
        assert 'Markdown' in hand['content']
        assert call('read_knowledge', kind='post', id=hand['article']['id'])['next_offset'] is None
        assert any(item['id'] == hand['workspace']['id'] for item in call('list_workspaces')['items'])
        call('delete_article', id=hand['article']['id'], revision=hand['article']['revision'],
             mutation_id='qa-locked-article', error='系统文章')
        call('delete_workspace', id=hand['workspace']['id'], revision=hand['workspace']['revision'],
             mutation_id='qa-locked-workspace', error='系统知识库')

        ws = call('save_workspace', name='从 MCP 创建', mutation_id='qa-make-workspace')
        ws = call('save_workspace', id=ws['id'], revision=ws['revision'], name='从 MCP 改名', mutation_id='qa-edit-workspace')
        parent = call('save_article', title='父文章', name='mcp-parent', workspace_id=ws['id'], mutation_id='qa-parent-create')
        a = call('save_article', title='子文章 A', name='mcp-child-a', workspace_id=ws['id'], parent_id=parent['id'],
                 status='published', mutation_id='qa-child-a-create')
        b = call('save_article', title='子文章 B', name='mcp-child-b', workspace_id=ws['id'], parent_id=parent['id'],
                 mutation_id='qa-child-b-create')
        orphan = call('save_article', title='顶级文章', name='mcp-root', workspace_id=ws['id'], mutation_id='qa-root-create')
        call('save_article', title='父级错误', name='mcp-bad-parent', workspace_id=ws['id'], parent_id=2147483647,
             mutation_id='qa-wrong-parent', error='父文章不存在')
        vis = call('read_knowledge', kind='post', id=a['id'])
        assert vis['item']['parent_id'] == parent['id'] and vis['item']['status'] == 'published'

        tree = call('get_workspace_tree', workspace_id=ws['id'])
        assert tree['workspace']['name'] == '从 MCP 改名'
        parent_node = next(node for node in tree['tree'] if node['id'] == parent['id'])
        order = {'workspace_id': ws['id'], 'parent_id': parent['id'], 'revision': parent_node['revision'],
                 'children_order': [b['id'], a['id']], 'mutation_id': 'qa-sort-children'}
        reordered = call('reorder_articles', order)
        assert reordered == call('reorder_articles', order)
        assert reordered['revision'] == order['revision'] + 1
        call('reorder_articles', {**order, 'mutation_id': 'qa-sort-stale'}, error='排序已被修改')
        call('reorder_articles', {**order, 'revision': reordered['revision'], 'children_order': [b['id']],
                                  'mutation_id': 'qa-sort-incomplete'}, error='同级文章已变化')
        call('reorder_articles', workspace_id=ws['id'], parent_id=0, revision=tree['workspace']['revision'],
             children_order=[orphan['id'], parent['id']], mutation_id='qa-sort-roots')
        tree = call('get_workspace_tree', workspace_id=ws['id'])
        assert [node['id'] for node in tree['tree']] == [orphan['id'], parent['id']]
        assert [node['id'] for node in tree['tree'][1]['children']] == [b['id'], a['id']]
        relocated = call('save_article', id=a['id'], revision=vis['item']['revision'], parent_id=0,
                         title='移到顶级', mutation_id='qa-move-article')
        assert relocated['level'] == 0 and relocated['parent_id'] == 0

        call('delete_workspace', id=ws['id'], revision=tree['workspace']['revision'],
             mutation_id='qa-cannot-delete-populated', error='仍有')
        call('delete_article', id=parent['id'], revision=reordered['revision'], mutation_id='qa-need-recursion', error='recursive=true')
        call('delete_article', id=parent['id'], revision=reordered['revision'], recursive=True, mutation_id='qa-delete-tree')
        call('delete_article', id=orphan['id'], revision=orphan['revision'], mutation_id='qa-delete-orphan')
        call('delete_article', id=a['id'], revision=relocated['revision'], mutation_id='qa-delete-relocated')
        assert call('get_workspace_tree', workspace_id=ws['id'])['tree'] == []
        data = {'id': ws['id'], 'revision': tree['workspace']['revision'], 'mutation_id': 'qa-delete-workspace'}
        assert call('delete_workspace', data) == call('delete_workspace', data) == {'id': ws['id'], 'deleted': True}
