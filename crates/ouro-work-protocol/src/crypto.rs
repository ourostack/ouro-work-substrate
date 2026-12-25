//! The mail envelope: a random AES-256-GCM content key seals the bytes, and RSA-OAEP with SHA-256 (and MGF1-SHA-256)
//! wraps that key for the recipient. This is `RSA_PKCS1_OAEP_PADDING` with `oaepHash: "sha256"` in Node.
//!
//! The padding must be OAEP. PKCS#1 v1.5 wrapped keys (what Cloudflare's workerd writes when the padding is left
//! unnamed) are rejected here rather than silently accepted, matching Node's reader.

use aes_gcm::aead::generic_array::GenericArray;
use aes_gcm::aead::{AeadInPlace, KeyInit};
use aes_gcm::Aes256Gcm;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use rand::rngs::SysRng;
use rand::TryRng;
use rsa::pkcs8::{DecodePrivateKey, DecodePublicKey};
use rsa::sha2::Sha256;
use rsa::{PrivateKey, PublicKey};

use crate::types::{EncryptedPayload, EnvelopeAlgorithm};

const TAG_LEN: usize = 16;
const NONCE_LEN: usize = 12;

#[derive(Debug)]
pub enum CryptoError {
    Key(String),
    Base64(&'static str),
    Wrap(String),
    Unwrap(String),
    BadLength(&'static str),
    Authentication,
}

impl std::fmt::Display for CryptoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CryptoError::Key(why) => write!(f, "invalid key: {why}"),
            CryptoError::Base64(field) => write!(f, "{field} is not valid base64"),
            CryptoError::Wrap(why) => write!(f, "could not wrap the content key: {why}"),
            CryptoError::Unwrap(why) => write!(f, "could not unwrap the content key: {why}"),
            CryptoError::BadLength(field) => write!(f, "{field} has the wrong length"),
            CryptoError::Authentication => write!(f, "ciphertext failed authentication"),
        }
    }
}

impl std::error::Error for CryptoError {}

fn decode(field: &'static str, value: &str) -> Result<Vec<u8>, CryptoError> {
    STANDARD
        .decode(value)
        .map_err(|_| CryptoError::Base64(field))
}

/// Seals `plaintext` for the holder of the PEM-encoded SPKI public key.
pub fn encrypt_for_mail_key(
    plaintext: &[u8],
    public_key_pem: &str,
    key_id: &str,
) -> Result<EncryptedPayload, CryptoError> {
    let public_key = PublicKey::from_public_key_pem(public_key_pem)
        .map_err(|e| CryptoError::Key(e.to_string()))?;
    let mut content_key = [0u8; 32];
    let mut nonce = [0u8; NONCE_LEN];
    SysRng
        .try_fill_bytes(&mut content_key)
        .and_then(|()| SysRng.try_fill_bytes(&mut nonce))
        .map_err(|e| CryptoError::Wrap(e.to_string()))?;

    let cipher = Aes256Gcm::new(GenericArray::from_slice(&content_key));
    let mut buffer = plaintext.to_vec();
    let tag = cipher
        .encrypt_in_place_detached(GenericArray::from_slice(&nonce), b"", &mut buffer)
        .map_err(|_| CryptoError::Authentication)?;
    let wrapped = public_key
        .oaep_encrypt::<Sha256>(&content_key)
        .map_err(|e| CryptoError::Wrap(e.to_string()))?;

    Ok(EncryptedPayload {
        algorithm: EnvelopeAlgorithm::RsaOaepSha256A256Gcm,
        key_id: key_id.to_owned(),
        wrapped_key: STANDARD.encode(wrapped),
        iv: STANDARD.encode(nonce),
        auth_tag: STANDARD.encode(tag),
        ciphertext: STANDARD.encode(buffer),
    })
}

/// Opens a sealed payload with the PEM-encoded PKCS#8 private key. Any tampering, wrong key, or wrong padding is an error.
pub fn decrypt_mail_payload(
    payload: &EncryptedPayload,
    private_key_pem: &str,
) -> Result<Vec<u8>, CryptoError> {
    let private_key =
        PrivateKey::from_pkcs8_pem(private_key_pem).map_err(|e| CryptoError::Key(e.to_string()))?;
    let content_key = private_key
        .oaep_decrypt::<Sha256>(&decode("wrappedKey", &payload.wrapped_key)?)
        .map_err(|e| CryptoError::Unwrap(e.to_string()))?;
    if content_key.len() != 32 {
        return Err(CryptoError::BadLength("content key"));
    }
    let nonce = decode("iv", &payload.iv)?;
    if nonce.len() != NONCE_LEN {
        return Err(CryptoError::BadLength("iv"));
    }
    let tag = decode("authTag", &payload.auth_tag)?;
    if tag.len() != TAG_LEN {
        return Err(CryptoError::BadLength("authTag"));
    }
    let mut buffer = decode("ciphertext", &payload.ciphertext)?;
    Aes256Gcm::new(GenericArray::from_slice(&content_key))
        .decrypt_in_place_detached(
            GenericArray::from_slice(&nonce),
            b"",
            &mut buffer,
            GenericArray::from_slice(&tag),
        )
        .map_err(|_| CryptoError::Authentication)?;
    Ok(buffer)
}
