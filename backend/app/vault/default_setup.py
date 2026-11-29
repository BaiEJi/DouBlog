"""Generate and verify Vault key material for the fixed server password."""

from base64 import b64decode, b64encode
from hmac import compare_digest
import json
from os import urandom

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id


DEFAULT_VAULT_MASTER_PASSWORD = 'lizhangyansecret'
DEFAULT_KDF_PARAMS = {'t': 2, 'm': 32768, 'p': 1}


def matches_fixed_password(password):
    return isinstance(password, str) and password.isascii() and compare_digest(password, DEFAULT_VAULT_MASTER_PASSWORD)


def _derive_key(salt, params):
    return Argon2id(salt=salt, length=32, iterations=params['t'],
                    memory_cost=params['m'], lanes=params['p']).derive(DEFAULT_VAULT_MASTER_PASSWORD.encode())


def _wrap_key(key, content):
    nonce = urandom(12)
    ciphertext = AESGCM(key).encrypt(nonce, content, None)
    return {'n': b64encode(nonce).decode(), 'ct': b64encode(ciphertext).decode()}


def unwrap_fixed_material(params, salt, wrapped):
    # Backups can contain attacker-supplied Argon2 costs. Bound server work
    # before deriving a key, while accepting reasonable older configurations.
    if not (1 <= params['t'] <= 8 and 8192 <= params['m'] <= 131072 and 1 <= params['p'] <= 4):
        raise ValueError('备份的密钥派生参数不受支持')
    try:
        key = _derive_key(b64decode(salt, validate=True), params)
        content = AESGCM(key).decrypt(b64decode(wrapped['n'], validate=True),
                                      b64decode(wrapped['ct'], validate=True), None)
    except (InvalidTag, ValueError, TypeError):
        raise ValueError('备份必须使用当前固定主密码') from None
    if len(content) != 32:
        raise ValueError('备份的库密钥长度无效')
    return content


def check_fixed_material(params, salt, wrapped):
    unwrap_fixed_material(params, salt, wrapped)


def create_default_material():
    vault_key = AESGCM.generate_key(bit_length=256)
    salt = urandom(16)
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public_bytes = private.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    private_bytes = private.private_bytes(serialization.Encoding.DER, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    intake_key = {
        'public_key': b64encode(public_bytes).decode(),
        'wrapped_private_key': _wrap_key(vault_key, private_bytes),
    }
    return {
        'kdf_algo': 'argon2id',
        'kdf_params': json.dumps(DEFAULT_KDF_PARAMS),
        'kdf_salt': b64encode(salt).decode(),
        'wrapped_vault_key': json.dumps(_wrap_key(_derive_key(salt, DEFAULT_KDF_PARAMS), vault_key)),
        'intake_key': json.dumps(intake_key),
    }
