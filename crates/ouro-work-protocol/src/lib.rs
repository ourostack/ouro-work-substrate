//! Rust half of the Ouro Work protocol v1. The wire contract is the shared JSON Schema in
//! `packages/work-protocol/schemas/`; this crate's tests load that exact schema and the golden fixtures.

pub mod crypto;
pub mod mail;
pub mod types;

pub use crypto::{decrypt_mail_payload, encrypt_for_mail_key, CryptoError};
pub use mail::{
    classify_resolved_mail_placement, mail_authentication_failed, mail_threading_headers,
    normalize_mail_address, InvalidEmailAddress, RawReferences, ResolvedMailAddress,
    ThreadingHeaders,
};
pub use types::*;
