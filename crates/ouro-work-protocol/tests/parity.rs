//! Parity with the TypeScript package: the Rust types, schema validation and behavior all run against the exact
//! files in `packages/work-protocol/schemas/` and `packages/work-protocol/fixtures/`.

use std::path::PathBuf;

use ouro_work_protocol::*;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{json, Value};

fn package_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/work-protocol")
}

fn load(relative: &str) -> Value {
    let path = package_dir().join(relative);
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn validator(schema: &Value, def: &str) -> jsonschema::Validator {
    let defs = schema.get("$defs").expect("schema has $defs");
    assert!(defs.get(def).is_some(), "no such $defs entry: {def}");
    let wrapper = json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$ref": format!("#/$defs/{def}"),
        "$defs": defs,
    });
    jsonschema::options()
        .with_draft(jsonschema::Draft::Draft202012)
        .should_validate_formats(true)
        .build(&wrapper)
        .unwrap_or_else(|e| panic!("{def} does not compile: {e}"))
}

fn roundtrip<T: DeserializeOwned + Serialize>(value: &Value) -> Value {
    let typed: T =
        serde_json::from_value(value.clone()).unwrap_or_else(|e| panic!("deserialize: {e}"));
    serde_json::to_value(typed).expect("serialize")
}

fn roundtrip_def(def: &str, value: &Value) -> Value {
    match def {
        "EncryptedPayload" => roundtrip::<EncryptedPayload>(value),
        "MailAutonomyDecisionCode" => roundtrip::<MailAutonomyDecisionCode>(value),
        "MailPlacement" => roundtrip::<MailPlacement>(value),
        "MailSenderPolicyRecord" => roundtrip::<MailSenderPolicyRecord>(value),
        "MailAutonomyPolicy" => roundtrip::<MailAutonomyPolicy>(value),
        "MailAutonomyDecision" => roundtrip::<MailAutonomyDecision>(value),
        "MailDecisionRecord" => roundtrip::<MailDecisionRecord>(value),
        "MailScreenerCandidate" => roundtrip::<MailScreenerCandidate>(value),
        "MailOutboundRecord" => roundtrip::<MailOutboundRecord>(value),
        "MailroomRegistry" => roundtrip::<MailroomRegistry>(value),
        "PrivateMailEnvelope" => roundtrip::<PrivateMailEnvelope>(value),
        "StoredMailMessage" => roundtrip::<StoredMailMessage>(value),
        "TripRecord" => roundtrip::<TripRecord>(value),
        "TripLedgerRegistry" => roundtrip::<TripLedgerRegistry>(value),
        "ErrorResponse" => roundtrip::<ErrorResponse>(value),
        "MailIngressHealthResponse" => roundtrip::<MailIngressHealthResponse>(value),
        "MailControlHealthResponse" => roundtrip::<MailControlHealthResponse>(value),
        "MailboxEnsureRequest" => roundtrip::<MailboxEnsureRequest>(value),
        "MailboxRotateKeysRequest" => roundtrip::<MailboxRotateKeysRequest>(value),
        "MailboxEnsureResponse" => roundtrip::<MailboxEnsureResponse>(value),
        "AcsEventGridRequest" => roundtrip::<AcsEventGridRequest>(value),
        "AcsEventGridResponse" => roundtrip::<AcsEventGridResponse>(value),
        "TripControlHealthResponse" => roundtrip::<TripControlHealthResponse>(value),
        "LedgerEnsureRequest" => roundtrip::<LedgerEnsureRequest>(value),
        "LedgerEnsureResponse" => roundtrip::<LedgerEnsureResponse>(value),
        "TripUpsertRequest" => roundtrip::<TripUpsertRequest>(value),
        "TripUpsertResponse" => roundtrip::<TripUpsertResponse>(value),
        "TripGetRequest" => roundtrip::<TripGetRequest>(value),
        "TripGetResponse" => roundtrip::<TripGetResponse>(value),
        "TripListRequest" => roundtrip::<TripListRequest>(value),
        "TripListResponse" => roundtrip::<TripListResponse>(value),
        other => panic!("golden fixture uses {other}, which has no Rust type in this test"),
    }
}

fn entries<'a>(golden: &'a Value, key: &str) -> &'a Vec<Value> {
    golden[key]
        .as_array()
        .unwrap_or_else(|| panic!("golden.{key} is an array"))
}

fn field<'a>(entry: &'a Value, key: &str) -> &'a str {
    entry[key]
        .as_str()
        .unwrap_or_else(|| panic!("golden entry has string {key}"))
}

#[test]
fn schema_compiles_every_definition() {
    let schema = load("schemas/work-protocol.v1.schema.json");
    for def in schema["$defs"].as_object().expect("$defs").keys() {
        validator(&schema, def);
    }
}

#[test]
fn golden_valid_payloads_validate_and_round_trip_unchanged() {
    let schema = load("schemas/work-protocol.v1.schema.json");
    let golden = load("fixtures/golden.v1.json");
    let valid = entries(&golden, "valid");
    assert!(valid.len() > 30);
    for entry in valid {
        let (def, name, value) = (field(entry, "def"), field(entry, "name"), &entry["value"]);
        let result = validator(&schema, def).validate(value);
        assert!(
            result.is_ok(),
            "{def}/{name} should validate: {:?}",
            result.err().map(|e| e.to_string())
        );
        assert_eq!(
            &roundtrip_def(def, value),
            value,
            "{def}/{name} changed in a serde round trip"
        );
    }
}

#[test]
fn golden_invalid_payloads_are_rejected_by_the_schema() {
    let schema = load("schemas/work-protocol.v1.schema.json");
    let golden = load("fixtures/golden.v1.json");
    let invalid = entries(&golden, "invalid");
    assert!(invalid.len() > 15);
    for entry in invalid {
        let (def, name) = (field(entry, "def"), field(entry, "name"));
        assert!(
            !validator(&schema, def).is_valid(&entry["value"]),
            "{def}/{name} should be rejected"
        );
    }
}

#[test]
fn serde_types_reject_the_reconciled_constants_they_pin() {
    let wrong_algorithm = json!({ "algorithm": "RSA-PKCS1-v1_5", "keyId": "k", "wrappedKey": "w", "iv": "i", "authTag": "t", "ciphertext": "c" });
    assert!(serde_json::from_value::<EncryptedPayload>(wrong_algorithm).is_err());
    assert!(serde_json::from_value::<ErrorResponse>(json!({ "ok": true, "error": "x" })).is_err());
    assert!(serde_json::from_value::<TripListRequest>(json!({ "agentId": "a" })).is_ok());
    assert!(
        serde_json::from_value::<MailAutonomyDecisionCode>(json!("send-as-human-allowed")).is_err()
    );
}

#[test]
fn openapi_refs_resolve_to_schema_definitions() {
    let schema = load("schemas/work-protocol.v1.schema.json");
    let openapi = load("schemas/work-api.v1.openapi.json");
    let text = openapi.to_string();
    let mut checked = 0;
    for chunk in text.split("work-protocol.v1.schema.json#/$defs/").skip(1) {
        let name: String = chunk
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect();
        assert!(
            schema["$defs"].get(&name).is_some(),
            "OpenAPI references unknown definition {name}"
        );
        checked += 1;
    }
    assert!(checked > 0, "OpenAPI should reference the schema");
}

fn behavior() -> Value {
    load("fixtures/behavior.v1.json")
}

fn private_key_pem(behavior: &Value) -> String {
    let der = field(&behavior["key"], "privateKeyPkcs8DerBase64");
    let body: Vec<&str> = der
        .as_bytes()
        .chunks(64)
        .map(|c| std::str::from_utf8(c).expect("ascii"))
        .collect();
    format!(
        "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
        body.join("\n")
    )
}

fn payload(value: &Value) -> EncryptedPayload {
    serde_json::from_value(value.clone()).expect("payload")
}

#[test]
fn opens_the_payload_sealed_by_typescript() {
    let behavior = behavior();
    let opened = decrypt_mail_payload(&payload(&behavior["tsSealed"]), &private_key_pem(&behavior))
        .expect("decrypts");
    assert_eq!(
        String::from_utf8(opened).expect("utf-8"),
        field(&behavior, "plaintext")
    );
}

#[test]
fn opens_the_payload_sealed_by_rust_and_checked_in() {
    let behavior = behavior();
    let opened = decrypt_mail_payload(
        &payload(&behavior["rustSealed"]),
        &private_key_pem(&behavior),
    )
    .expect("decrypts");
    assert_eq!(
        String::from_utf8(opened).expect("utf-8"),
        field(&behavior, "plaintext")
    );
}

#[test]
fn seals_and_opens_its_own_payloads_with_fresh_randomness() {
    let behavior = behavior();
    let public = field(&behavior["key"], "publicKeyPem");
    let first = encrypt_for_mail_key(b"same bytes", public, "mail_vector_key").expect("seals");
    let second = encrypt_for_mail_key(b"same bytes", public, "mail_vector_key").expect("seals");
    assert_ne!(first.wrapped_key, second.wrapped_key);
    assert_ne!(first.iv, second.iv);
    assert_eq!(
        decrypt_mail_payload(&first, &private_key_pem(&behavior)).expect("opens"),
        b"same bytes"
    );
}

#[test]
fn refuses_pkcs1_v1_5_wrapped_keys() {
    let behavior = behavior();
    let result = decrypt_mail_payload(
        &payload(&behavior["pkcs1V15Wrapped"]),
        &private_key_pem(&behavior),
    );
    assert!(matches!(result, Err(CryptoError::Unwrap(_))), "{result:?}");
}

#[test]
fn refuses_tampering() {
    let behavior = behavior();
    let pem = private_key_pem(&behavior);
    let good = payload(&behavior["tsSealed"]);

    let mut bad_tag = good.clone();
    bad_tag.auth_tag = payload(&behavior["rustSealed"]).auth_tag;
    assert!(matches!(
        decrypt_mail_payload(&bad_tag, &pem),
        Err(CryptoError::Authentication)
    ));

    let mut bad_ciphertext = good.clone();
    bad_ciphertext.ciphertext = payload(&behavior["rustSealed"]).ciphertext;
    assert!(matches!(
        decrypt_mail_payload(&bad_ciphertext, &pem),
        Err(CryptoError::Authentication)
    ));

    let mut short_iv = good.clone();
    short_iv.iv = "AAAA".to_owned();
    assert!(matches!(
        decrypt_mail_payload(&short_iv, &pem),
        Err(CryptoError::BadLength("iv"))
    ));

    let mut short_tag = good.clone();
    short_tag.auth_tag = "AAAA".to_owned();
    assert!(matches!(
        decrypt_mail_payload(&short_tag, &pem),
        Err(CryptoError::BadLength("authTag"))
    ));

    let mut not_base64 = good.clone();
    not_base64.iv = "***".to_owned();
    assert!(matches!(
        decrypt_mail_payload(&not_base64, &pem),
        Err(CryptoError::Base64("iv"))
    ));

    let mut garbage_key = good.clone();
    garbage_key.wrapped_key = "***".to_owned();
    assert!(matches!(
        decrypt_mail_payload(&garbage_key, &pem),
        Err(CryptoError::Base64("wrappedKey"))
    ));

    assert!(matches!(
        decrypt_mail_payload(&good, "not a key"),
        Err(CryptoError::Key(_))
    ));
    assert!(matches!(
        encrypt_for_mail_key(b"x", "not a key", "k"),
        Err(CryptoError::Key(_))
    ));
}

#[test]
fn quarantines_failed_native_authentication_before_any_sender_policy() {
    let behavior = behavior();
    let cases = behavior["classification"]
        .as_array()
        .expect("classification vectors");
    assert!(cases.len() >= 10);
    for case in cases {
        let name = field(case, "name");
        let resolved: ResolvedMailAddress =
            serde_json::from_value(case["resolved"].clone()).expect("resolved");
        let policies: Vec<MailSenderPolicyRecord> =
            serde_json::from_value(case["senderPolicies"].clone()).expect("policies");
        let authentication: Option<MailAuthenticationSummary> = case
            .get("authentication")
            .map(|a| serde_json::from_value(a.clone()).expect("auth"));
        let got = classify_resolved_mail_placement(
            &policies,
            &resolved,
            field(case, "sender"),
            authentication.as_ref(),
        );
        assert_eq!(
            serde_json::to_value(got).expect("serialize"),
            case["expected"],
            "{name}"
        );
    }
}

#[test]
fn authentication_failure_is_dmarc_fail_or_spf_and_dkim_both_failing() {
    use MailAuthenticationState::*;
    let summary = |spf, dkim, dmarc| MailAuthenticationSummary {
        spf,
        dkim,
        dmarc,
        arc: None,
    };
    assert!(!mail_authentication_failed(Option::None));
    assert!(mail_authentication_failed(Some(&summary(Pass, Pass, Fail))));
    assert!(mail_authentication_failed(Some(&summary(Fail, Fail, Pass))));
    assert!(!mail_authentication_failed(Some(&summary(
        Fail, Pass, Pass
    ))));
    assert!(!mail_authentication_failed(Some(&summary(
        Softfail, Fail, Unknown
    ))));
}

#[test]
fn normalizes_mail_addresses_like_typescript() {
    let behavior = behavior();
    for pair in behavior["normalizeMailAddress"]["valid"]
        .as_array()
        .expect("valid")
    {
        let (input, expected) = (
            pair[0].as_str().expect("input"),
            pair[1].as_str().expect("expected"),
        );
        assert_eq!(
            normalize_mail_address(input).as_deref(),
            Ok(expected),
            "{input}"
        );
    }
    for input in behavior["normalizeMailAddress"]["invalid"]
        .as_array()
        .expect("invalid")
    {
        let input = input.as_str().expect("input");
        assert_eq!(
            normalize_mail_address(input),
            Err(InvalidEmailAddress(input.to_owned())),
            "{input:?}"
        );
    }
    assert_eq!(
        InvalidEmailAddress("x".into()).to_string(),
        "Invalid email address: x"
    );
}

#[test]
fn normalizes_threading_headers_like_typescript() {
    let behavior = behavior();
    for case in behavior["threadingHeaders"]
        .as_array()
        .expect("threading vectors")
    {
        let input = &case["input"];
        let references: Option<RawReferences> = input
            .get("references")
            .map(|r| serde_json::from_value(r.clone()).expect("references"));
        let got = mail_threading_headers(
            input.get("inReplyTo").and_then(Value::as_str),
            references.as_ref(),
        );
        assert_eq!(
            serde_json::to_value(got).expect("serialize"),
            case["expected"],
            "{}",
            field(case, "name")
        );
    }
}

#[test]
fn crypto_errors_read_well() {
    assert_eq!(
        CryptoError::Authentication.to_string(),
        "ciphertext failed authentication"
    );
    assert_eq!(
        CryptoError::BadLength("iv").to_string(),
        "iv has the wrong length"
    );
    assert_eq!(
        CryptoError::Base64("iv").to_string(),
        "iv is not valid base64"
    );
    assert!(CryptoError::Key("k".into())
        .to_string()
        .contains("invalid key"));
    assert!(CryptoError::Wrap("w".into()).to_string().contains("wrap"));
    assert!(CryptoError::Unwrap("u".into())
        .to_string()
        .contains("unwrap"));
}
