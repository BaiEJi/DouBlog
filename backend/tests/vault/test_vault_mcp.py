from base64 import b64encode

from fastapi.testclient import TestClient


ADMIN = '/api/confcenter/mcp/vault'


def box(number):
    return {'n': b64encode(bytes([number]) * 12).decode(), 'ct': b64encode(bytes([number]) * 32).decode()}


def test_cipher_mcp_keeps_receipts_and_checks_versions(app, auth_headers):
    with TestClient(app) as client:
        initialized = client.post('/api/vault/account/default', headers=auth_headers)
        assert initialized.status_code == 201
        key = client.get('/api/vault/account', headers=auth_headers).json()['data']['kdf_salt']
        issued = client.post(ADMIN + '/tokens', headers=auth_headers, json={'name': 'Vault MCP QA'})
        headers = {'Authorization': 'Bearer ' + issued.json()['data']['token'],
                   'Accept': 'application/json, text/event-stream'}

        def rpc(method, **params):
            response = client.post('/mcp/vault', headers=headers, json={
                'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params,
            })
            assert response.status_code == 200
            return response.json()

        def call(name, **args):
            return rpc('tools/call', name=name, arguments=args)['result']

        assert not rpc('tools/list')['result']['tools']
        for name in ('read_vault_data', 'save_vault_data', 'manage_vault_entry',
                     'set_vault_trash_state', 'manage_vault_backup'):
            assert client.put(ADMIN + '/tools/' + name, headers=auth_headers, json={'enabled': True}).status_code == 200

        material = call('read_vault_data', action='unlock')['structuredContent']
        assert material['kdf_salt'] == key
        assert 'recovery_wrapped_vault_key' not in material
        options = dict(action='entry', expected_key=key, mutation_id='test-create-01', blob=box(3))
        first = call('save_vault_data', **options)['structuredContent']
        assert call('save_vault_data', **options)['structuredContent'] == first
        assert call('save_vault_data', **dict(options, blob=box(4)))['isError']
        assert call('save_vault_data', **options, password='not-a-server-argument')['isError']
        assert call('save_vault_data', **dict(options, action='group', expected_nonce=None))['isError']

        item = first['id']
        updated = call('save_vault_data', action='entry', expected_key=key, mutation_id='test-update-01',
                       item_id=item, expected_item_nonce=box(3)['n'], blob=box(4))['structuredContent']
        assert call('save_vault_data', action='entry', expected_key=key, mutation_id='test-update-02', item_id=item,
                    expected_item_nonce=box(3)['n'], blob=box(5))['isError']
        assert call('read_vault_data', action='get', item_id=item)['structuredContent']['blob'] == box(4)
        assert call('manage_vault_entry', action='purge', mutation_id='test-purge-01', expected_key=key,
                    item_id=item, expected_item_nonce=updated['nonce'])['isError']

        snapshot = call('manage_vault_backup', action='export')['structuredContent']
        call('save_vault_data', action='category', mutation_id='test-catalog-01', expected_key=key,
             expected_nonce=None, blob=box(7))
        assert call('save_vault_data', action='category', mutation_id='test-catalog-02', expected_key=key,
                    expected_nonce=None, blob=box(8))['isError']
        assert call('manage_vault_backup', action='restore', mutation_id='test-restore-01', expected_snapshot=snapshot['snapshot'],
                    backup=snapshot['backup'])['isError']
        assert client.get('/api/vault/account', headers=auth_headers).json()['data']['category_catalog'] == box(7)

        trashed = call('set_vault_trash_state', mutation_id='test-trash-01', item_id=item, trashed=True)
        assert trashed['structuredContent']['trashed']
        assert call('manage_vault_entry', action='purge', mutation_id='test-purge-02', expected_key=key,
                    item_id=item, expected_item_nonce=updated['nonce'])['structuredContent']['attachments_purged']
        expected = call('manage_vault_backup', action='export')['structuredContent']['snapshot']
        result = call('manage_vault_backup', action='restore', mutation_id='test-restore-02', expected_snapshot=expected,
                      backup=snapshot['backup'])
        assert result['structuredContent'] == {'imported_items': 1, 'imported_attachments': 0}
