import json

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.vault.intake import seal_entry
from app.vault.mcp_api import VaultCipher
from app.vault.models import VaultAccount, VaultItem


ADMIN = '/api/confcenter/mcp/vault'
TOOLS = {'create_group', 'add_password', 'list_passwords', 'find_password', 'update_password', 'delete_password'}


def test_vault_http_mcp_manages_accounts_and_keeps_legacy_data(app, auth_headers):
    with TestClient(app) as client:
        assert client.post('/api/vault/account/default', headers=auth_headers).status_code == 201
        issued = client.post(ADMIN + '/tokens', headers=auth_headers, json={'name': 'Vault MCP QA'})
        headers = {'Authorization': 'Bearer ' + issued.json()['data']['token'],
                   'Accept': 'application/json, text/event-stream'}

        def rpc(method, **params):
            response = client.post('/mcp/vault', headers=headers, json={
                'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params,
            })
            assert response.status_code == 200
            return response.json()

        def call(tool, **args):
            result = rpc('tools/call', name=tool, arguments=args)['result']
            assert not result.get('isError'), result
            return result['structuredContent']

        assert not rpc('tools/list')['result']['tools']
        for name in TOOLS:
            assert client.put(ADMIN + '/tools/' + name, headers=auth_headers, json={'enabled': True}).is_success
        assert {t['name'] for t in rpc('tools/list')['result']['tools']} == TOOLS
        assert 'error' in rpc('tools/call', name='read_vault_data', arguments={'action': 'unlock'})
        assert rpc('tools/call', name='find_password', arguments={'include_password': True})['result']['isError']
        assert call('list_passwords') == {'items': [], 'total': 0, 'unreadable': 0}
        group = call('create_group', name='研发组')
        assert call('create_group', name='研发组') == group
        fields = {
            'name': '邮件账号', 'username': 'demo@example.test', 'website': '邮箱', 'group_id': group['id'],
            'nickname': '邮件', 'password': '  new fake password  ',
            'url': 'https://example.test/login', 'url_label': '主页',
            'notes': '  两行备注\n第二行\n', 'purpose': '工作', 'app_name': '办公邮箱', 'real_name': '测试账号',
            'expiry_days': 90, 'other_urls': [{'value': 'https://example.test/sso', 'label': '单点登录'}],
            'secrets': [{'kind': 'security_question', 'question': '示例问题', 'value': 'fake answer'}],
            'custom_fields': [
                {'key': '机密编号', 'value': 'private field value', 'secret': True},
                {'key': '显示编号', 'value': 'public field value', 'secret': False},
            ],
        }
        added = call('add_password', **fields)
        assert call('find_password', query='研发组 邮箱')['items'][0]['id'] == added['id']
        summary = call('list_passwords')['items'][0]
        assert set(summary) == {'id', 'name', 'website', 'username', 'group'}
        detail = call('find_password', item_id=added['id'])
        assert 'password' not in detail
        assert detail['secrets'] == [{'kind': 'security_question', 'question': '示例问题'}]
        assert detail['custom_fields'][0] == {'key': '机密编号', 'secret': True}
        assert detail['custom_fields'][1] == fields['custom_fields'][1]
        password_only = call('find_password', item_id=added['id'], include_password=True)
        assert password_only['password'] == fields['password']
        assert password_only['secrets'] == detail['secrets']
        assert 'password' not in call('find_password', item_id=added['id'], include_secrets=True)
        complete = call('find_password', item_id=added['id'], include_password=True, include_secrets=True)
        assert {field: complete[field] for field in fields} == fields
        assert rpc('tools/call', name='find_password', arguments={'include_secrets': True})['result']['isError']
        assert rpc('tools/call', name='update_password', arguments={
            'item_id': added['id'], 'expiry_days': 3651,
        })['result']['isError']
        call('update_password', item_id=added['id'], expiry_days=None, url='', url_label='',
             notes='', secrets=[], custom_fields=[])
        cleared = call('find_password', item_id=added['id'], include_secrets=True)
        assert cleared['expiry_days'] is None
        assert cleared['url'] == cleared['url_label'] == cleared['notes'] == ''
        assert cleared['other_urls'] == fields['other_urls']
        assert cleared['secrets'] == cleared['custom_fields'] == []
        assert cleared['nickname'] == fields['nickname']
        call('update_password', item_id=added['id'], other_urls=[])
        assert call('find_password', item_id=added['id'])['other_urls'] == []
        assert rpc('tools/call', name='add_password', arguments={
            'name': '无效分组', 'password': 'fake', 'group_id': 'g_missing',
        })['result']['isError']

        material = client.get('/api/vault/account', headers=auth_headers).json()['data']
        legacy = {'service': '旧账号', 'group_id': group['id'], 'site_name': '旧网站',
                  'login': 'old@example.test',
                  'password': {'value': 'legacy-fake'}, 'custom_fields': [{'key': '团队编号', 'value': '007'}],
                  'urls': [{'value': 'https://legacy.example.test'}, {'value': 'https://extra.example.test'}]}
        blob = seal_entry(material['intake_key']['public_key'], legacy)
        item = client.post('/api/vault/items', headers=auth_headers, json={'blob': blob}).json()['data']
        item_id = item['id']
        assert call('find_password', item_id=item_id, include_password=True)['password'] == 'legacy-fake'
        assert call('find_password', page_size=1)['has_more']
        inventory = call('list_passwords')
        assert inventory['total'] == 2
        assert {row['id'] for row in inventory['items']} == {item_id, added['id']}
        assert all(set(row) == {'id', 'name', 'website', 'username', 'group'} for row in inventory['items'])
        assert 'legacy-fake' not in json.dumps(inventory)
        call('update_password', item_id=item_id, password='  changed fake  ', url='https://login.example.test',
             username='new@example.test', purpose='学习')
        updated = call('find_password', item_id=item_id, include_password=True)
        assert updated['password'] == '  changed fake  '
        assert updated['username'] == 'new@example.test'
        assert updated['purpose'] == '学习'

        response = client.get('/api/vault/items', headers=auth_headers)
        assert 'changed fake' not in response.text
        item = next(row for row in response.json()['data']['items'] if row['id'] == item_id)
        with Session(app.state.engine) as session:
            cipher = VaultCipher(session.query(VaultAccount).one())
            saved = cipher.open(json.dumps(item['blob']))
            assert saved['custom_fields'] == legacy['custom_fields']
            assert saved['urls'][1] == legacy['urls'][1]
            assert saved['password_history'][0]['value'] == 'legacy-fake'
        call('update_password', item_id=item_id, group_id=None)
        assert call('find_password', item_id=item_id)['group'] == '未分组'
        assert call('delete_password', item_id=item_id)['trashed']
        assert call('delete_password', item_id=item_id)['trashed']
        assert not call('find_password', query='旧账号')['items']
        assert [row['id'] for row in call('list_passwords')['items']] == [added['id']]
        assert client.post(f'/api/vault/items/{item_id}/restore', headers=auth_headers).is_success
        assert call('find_password', item_id=item_id)['name'] == '旧账号'

        with Session(app.state.engine) as session:
            cipher = VaultCipher(session.query(VaultAccount).one())
            session.add_all(VaultItem(blob=json.dumps(cipher.seal({'service': f'账号 {index}'})))
                            for index in range(20))
            session.commit()
        inventory = call('list_passwords')
        assert len(inventory['items']) == inventory['total'] == 22
        no_password = call('add_password', name='仅保存账号')
        assert call('find_password', item_id=no_password['id'], include_password=True)['password'] == ''
