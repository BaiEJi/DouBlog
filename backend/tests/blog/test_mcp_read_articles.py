"""Exercise batch reading through the Blog MCP transport."""
from fastapi.testclient import TestClient
from sqlalchemy import event, select
from sqlalchemy.orm import Session

from app.blog.models import Post, Workspace
from app.confcenter.models import McpToolSetting


def test_read_articles_limit_order_and_continuation(app, auth_headers):
    engine = app.state.engine
    with Session(engine) as session, session.begin():
        first_workspace = session.scalar(select(Workspace).where(Workspace.system_key.is_(None)))
        second_workspace = Workspace(name='批量阅读测试库')
        session.add(second_workspace)
        session.flush()
        posts = [
            Post(title=f'文章 {index}', name=f'batch-article-{index}',
                 workspace_id=(first_workspace if index < 25 else second_workspace).id,
                 content='甲' * 8000 + '乙' if index == 0 else f'示例正文 {index}')
            for index in range(50)
        ]
        session.add_all(posts)
        session.add(McpToolSetting(module='blog', tool='read_articles', enabled=True))
        session.flush()
        ids = [post.id for post in posts]

    admin = '/api/confcenter/mcp/blog'
    with TestClient(app) as client:
        assert client.put(f'{admin}/tools/read_knowledge', headers=auth_headers, json={'enabled': True}).is_success
        token = client.post(f'{admin}/tokens', headers=auth_headers, json={'name': '批量文章测试'}).json()['data']['token']
        headers = {'Authorization': f'Bearer {token}', 'Accept': 'application/json, text/event-stream'}

        def rpc(method, **params):
            response = client.post('/mcp/blog', headers=headers, json={
                'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params,
            })
            assert response.is_success, response.text
            return response.json()

        def call(name, **arguments):
            return rpc('tools/call', name=name, arguments=arguments)['result']

        names = {item['name'] for item in rpc('tools/list')['result']['tools']}
        assert names == {'read_knowledge', 'read_knowledge_batch'}
        catalog = client.get('/api/confcenter/mcp', headers=auth_headers).json()['data']
        blog_tools = {tool['name']: tool for module in catalog if module['key'] == 'blog' for tool in module['tools']}
        assert blog_tools['read_knowledge_batch']['enabled'] and 'read_articles' not in blog_tools

        queries = []

        def count_article_reads(conn, cursor, statement, parameters, context, executemany):
            if statement.lstrip().lower().startswith('select') and 'from blog_posts' in statement.lower():
                queries.append(statement)

        event.listen(engine, 'before_cursor_execute', count_article_reads)
        try:
            data = call('read_knowledge_batch', ids=ids[::-1])['structuredContent']
        finally:
            event.remove(engine, 'before_cursor_execute', count_article_reads)

        assert len(queries) == 1 and 'substr(' in queries[0].lower()
        assert data['missing_ids'] == []
        assert [item['id'] for item in data['items']] == ids[::-1]
        assert len({item['workspace_id'] for item in data['items']}) == 2
        assert all(item['revision'] == 1 for item in data['items'])
        long_article = data['items'][-1]
        assert long_article['content'] == '甲' * 8000 and long_article['next_offset'] == 8000
        tail = call('read_knowledge', kind='post', id=ids[0], offset=long_article['next_offset'])['structuredContent']
        assert tail['content'] == '乙' and tail['next_offset'] is None

        missing = [2147483647, 2147483646]
        inputs = {'ids': [ids[1], missing[0], ids[1], missing[1]], 'max_chars': 2}
        preview = call('read_knowledge_batch', **inputs)['structuredContent']
        assert [item['id'] for item in preview['items']] == [ids[1]]
        assert preview['items'][0]['content'] == '示例' and preview['items'][0]['next_offset'] == 2
        assert preview['missing_ids'] == missing
        assert call('read_articles', **inputs)['structuredContent'] == preview
        assert call('read_knowledge_batch', ids=ids + [missing[0]])['isError']
        assert call('read_knowledge_batch', ids=[])['isError']

        assert client.put(f'{admin}/tools/read_knowledge_batch', headers=auth_headers, json={'enabled': False}).is_success
        for name in ('read_knowledge_batch', 'read_articles'):
            blocked = rpc('tools/call', name=name, arguments=inputs)
            assert blocked['error']['code'] == -32602
        assert client.put(f'{admin}/tools/read_articles', headers=auth_headers, json={'enabled': True}).is_success
        assert call('read_knowledge_batch', **inputs)['structuredContent'] == preview

    with Session(engine) as session:
        assert not any(session.scalars(select(Post.view_count).where(Post.id.in_(ids))))
