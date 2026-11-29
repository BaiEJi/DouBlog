"""Seal password additions to a public key whose private half lives in the vault."""

from base64 import b64decode, b64encode
from binascii import Error as Base64Error
from os import urandom

import orjson
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.serialization import load_der_public_key
from pydantic import BaseModel, ConfigDict, Field, model_validator

# Shared with the browser decoder. Prefix separates this version of sealed
# entries from the existing AES-GCM format within the same {n, ct} container.
INTAKE_PREFIX = b'DouBlogVaultRSA1'


def load_intake_public_key(value):
    try:
        key = load_der_public_key(b64decode(value, validate=True))
    except (Base64Error, ValueError):
        raise ValueError('无效的密码库接收公钥') from None
    if not isinstance(key, rsa.RSAPublicKey) or key.key_size != 2048:
        raise ValueError('无效的密码库接收公钥')
    return key


class IntakeBox(BaseModel):
    model_config = ConfigDict(extra='forbid')
    n: str = Field(min_length=16, max_length=16)
    ct: str = Field(min_length=24, max_length=8192)


class IntakeMaterial(BaseModel):
    model_config = ConfigDict(extra='forbid')
    public_key: str = Field(min_length=300, max_length=512)
    wrapped_private_key: IntakeBox

    @model_validator(mode='after')
    def validate_keys(self):
        load_intake_public_key(self.public_key)
        try:
            box = self.wrapped_private_key
            valid = len(b64decode(box.n, validate=True)) == 12 and len(b64decode(box.ct, validate=True)) >= 16
        except Base64Error:
            valid = False
        if not valid:
            raise ValueError('无效的接收私钥密文')
        return self


def _oaep():
    return padding.OAEP(mgf=padding.MGF1(hashes.SHA256()), algorithm=hashes.SHA256(), label=None)


def unwrap_intake_key(private_key, envelope):
    return private_key.decrypt(envelope, _oaep())


def seal_entry(public_key, entry):
    key = AESGCM.generate_key(bit_length=256)
    nonce = urandom(12)
    envelope = load_intake_public_key(public_key).encrypt(key, _oaep())
    ciphertext = AESGCM(key).encrypt(nonce, orjson.dumps(entry), None)
    return {'n': b64encode(nonce).decode(), 'ct': b64encode(INTAKE_PREFIX + envelope + ciphertext).decode()}
