//! Serde types for `work-protocol.v1.schema.json`. Field names, enum spellings and optionality follow the schema;
//! the golden fixtures prove every valid payload round-trips through these types unchanged.

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};

/// Deserializes a field where `null` and "absent" mean different things: absent is `None`, `null` is `Some(None)`.
mod nullable {
    use super::*;

    pub fn deserialize<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
    where
        D: Deserializer<'de>,
        T: Deserialize<'de>,
    {
        Option::<T>::deserialize(deserializer).map(Some)
    }
}

macro_rules! const_marker {
    ($(#[$meta:meta])* $name:ident, $ty:ty, $value:expr, $expecting:expr) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
        pub struct $name;

        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                $value.serialize(serializer)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                let value = <$ty>::deserialize(deserializer)?;
                if value == $value {
                    Ok($name)
                } else {
                    Err(serde::de::Error::custom(concat!("expected ", $expecting)))
                }
            }
        }
    };
}

const_marker!(
    /// The literal `1` carried by every versioned record.
    SchemaVersion1,
    u8,
    1,
    "schemaVersion 1"
);
const_marker!(
    /// The literal `true` of a success response.
    OkTrue,
    bool,
    true,
    "ok: true"
);
const_marker!(
    /// The literal `false` of an error response.
    OkFalse,
    bool,
    false,
    "ok: false"
);

macro_rules! string_enum {
    ($(#[$meta:meta])* $name:ident { $($variant:ident => $text:literal),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
        pub enum $name {
            $(#[serde(rename = $text)] $variant),+
        }
    };
}

string_enum!(TrustLevel { Self_ => "self", Family => "family", Friend => "friend", Known => "known", Stranger => "stranger" });
string_enum!(MailPlacement { Imbox => "imbox", Screener => "screener", Discarded => "discarded", Quarantine => "quarantine", Draft => "draft", Sent => "sent" });
string_enum!(MailCompartmentKind { Native => "native", Delegated => "delegated" });
string_enum!(MailAuthenticationState { Pass => "pass", Fail => "fail", Softfail => "softfail", Neutral => "neutral", None => "none", Unknown => "unknown" });
string_enum!(MailSenderPolicyAction { Allow => "allow", Discard => "discard", Quarantine => "quarantine" });
string_enum!(MailDecisionAction {
    LinkFriend => "link-friend", CreateFriend => "create-friend", AllowSender => "allow-sender", AllowSource => "allow-source",
    AllowDomain => "allow-domain", AllowThread => "allow-thread", Discard => "discard", Quarantine => "quarantine", Restore => "restore",
});
string_enum!(MailScreenerCandidateStatus { Pending => "pending", Allowed => "allowed", Discarded => "discarded", Quarantined => "quarantined", Restored => "restored" });
string_enum!(MailOutboundStatus {
    Draft => "draft", Sent => "sent", Submitted => "submitted", Accepted => "accepted", Delivered => "delivered", Bounced => "bounced",
    Suppressed => "suppressed", Quarantined => "quarantined", SpamFiltered => "spam-filtered", Failed => "failed",
});
string_enum!(MailboxRole { AgentNativeMailbox => "agent-native-mailbox", DelegatedHumanMailbox => "delegated-human-mailbox" });
string_enum!(MailSendAuthority { AgentNative => "agent-native" });
string_enum!(MailSendMode { Confirmed => "confirmed", Autonomous => "autonomous" });
string_enum!(MailOutboundProvider { LocalSink => "local-sink", AzureCommunicationServices => "azure-communication-services" });
string_enum!(MailOutboundDeliveryEventOutcome {
    Accepted => "accepted", Delivered => "delivered", Bounced => "bounced", Suppressed => "suppressed", Quarantined => "quarantined",
    SpamFiltered => "spam-filtered", Failed => "failed",
});
string_enum!(MailIngestKind { Smtp => "smtp", MboxImport => "mbox-import" });
string_enum!(MailAutonomyDecisionMode { Autonomous => "autonomous", ConfirmationRequired => "confirmation-required", Blocked => "blocked", Confirmed => "confirmed" });
string_enum!(MailAutonomyDecisionFallback { ConfirmSend => "CONFIRM_SEND", None => "none" });
string_enum!(
    /// Why a send was or was not allowed. `SendAuthorityNotAgentNative` is the reconciled code for a draft whose
    /// authority is not the agent's own mailbox; `DelegatedSendAsHumanNotAuthorized` is for delegated human mail.
    MailAutonomyDecisionCode {
        Allowed => "allowed", ExplicitConfirmation => "explicit-confirmation", AutonomyPolicyDisabled => "autonomy-policy-disabled",
        AutonomyKillSwitch => "autonomy-kill-switch", RecipientNotAllowed => "recipient-not-allowed",
        RecipientLimitExceeded => "recipient-limit-exceeded", AutonomousRateLimit => "autonomous-rate-limit",
        DelegatedSendAsHumanNotAuthorized => "delegated-send-as-human-not-authorized",
        SendAuthorityNotAgentNative => "send-authority-not-agent-native", AgentMismatch => "agent-mismatch",
        NativeMailboxMismatch => "native-mailbox-mismatch", DraftNotSendable => "draft-not-sendable",
    }
);
string_enum!(DecisionActorKind { Agent => "agent", Human => "human", System => "system" });
string_enum!(SenderPolicyMatchKind { Email => "email", Domain => "domain", Source => "source", Thread => "thread" });
string_enum!(TripStatus { Planned => "planned", Confirmed => "confirmed", InProgress => "in-progress", Completed => "completed", Cancelled => "cancelled" });
string_enum!(LegKind {
    Lodging => "lodging", Flight => "flight", Train => "train", GroundTransport => "ground-transport", RentalCar => "rental-car",
    Ferry => "ferry", Event => "event",
});
string_enum!(LegStatus { Tentative => "tentative", Confirmed => "confirmed", Changed => "changed", Cancelled => "cancelled", Refunded => "refunded" });
string_enum!(EvidenceDiscoveryMethod { Extracted => "extracted", Inferred => "inferred", OperatorSupplied => "operator_supplied" });

string_enum!(
    /// Only the private envelope's shape is `plaintext`; hosted storage always writes `encrypted`.
    PlaintextForm { Plaintext => "plaintext" }
);
string_enum!(EncryptedForm { Encrypted => "encrypted" });
string_enum!(EnvelopeAlgorithm { RsaOaepSha256A256Gcm => "RSA-OAEP-SHA256+A256GCM" });
string_enum!(MailIngressService { Ingress => "ouro-mail-ingress" });
string_enum!(MailControlService { Control => "ouro-mail-control" });
string_enum!(TripControlService { Control => "ouro-trip-control" });

/// A mail scope is `all`, `native`, `delegated` or `source:<name>`.
pub type MailSenderPolicyScope = String;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedPayload {
    pub algorithm: EnvelopeAlgorithm,
    pub key_id: String,
    pub wrapped_key: String,
    pub iv: String,
    pub auth_tag: String,
    pub ciphertext: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MailAuthenticationSummary {
    pub spf: MailAuthenticationState,
    pub dkim: MailAuthenticationState,
    pub dmarc: MailAuthenticationState,
    pub arc: MailAuthenticationState,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailDecisionActor {
    pub kind: DecisionActorKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub friend_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trust_level: Option<TrustLevel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MailSenderPolicyMatch {
    pub kind: SenderPolicyMatchKind,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailSenderPolicyRecord {
    pub schema_version: SchemaVersion1,
    pub policy_id: String,
    pub agent_id: String,
    pub scope: MailSenderPolicyScope,
    #[serde(rename = "match")]
    pub matcher: MailSenderPolicyMatch,
    pub action: MailSenderPolicyAction,
    pub actor: MailDecisionActor,
    pub reason: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailClassification {
    pub placement: MailPlacement,
    pub trust_reason: String,
    pub candidate: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authentication: Option<MailAuthenticationSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailDecisionRecord {
    pub schema_version: SchemaVersion1,
    pub id: String,
    pub agent_id: String,
    pub message_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate_id: Option<String>,
    pub action: MailDecisionAction,
    pub actor: MailDecisionActor,
    pub reason: String,
    pub previous_placement: MailPlacement,
    pub next_placement: MailPlacement,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub friend_id: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailScreenerCandidate {
    pub schema_version: SchemaVersion1,
    pub id: String,
    pub agent_id: String,
    pub mailbox_id: String,
    pub message_id: String,
    pub sender_email: String,
    pub sender_display: String,
    pub recipient: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_email: Option<String>,
    pub placement: MailPlacement,
    pub status: MailScreenerCandidateStatus,
    pub trust_reason: String,
    pub first_seen_at: String,
    pub last_seen_at: String,
    pub message_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_by_decision_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailAutonomyRateLimit {
    pub max_sends: u64,
    pub window_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailAutonomyPolicy {
    pub schema_version: SchemaVersion1,
    pub policy_id: String,
    pub agent_id: String,
    pub mailbox_address: String,
    pub enabled: bool,
    pub kill_switch: bool,
    pub allowed_recipients: Vec<String>,
    pub allowed_domains: Vec<String>,
    pub max_recipients_per_message: u64,
    pub rate_limit: MailAutonomyRateLimit,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<MailDecisionActor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailAutonomyDecision {
    pub schema_version: SchemaVersion1,
    pub allowed: bool,
    pub mode: MailAutonomyDecisionMode,
    pub code: MailAutonomyDecisionCode,
    pub reason: String,
    pub evaluated_at: String,
    pub recipients: Vec<String>,
    pub fallback: MailAutonomyDecisionFallback,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_sends_in_window: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailOutboundDeliveryEvent {
    pub schema_version: SchemaVersion1,
    pub provider: MailOutboundProvider,
    pub provider_event_id: String,
    pub provider_message_id: String,
    pub outcome: MailOutboundDeliveryEventOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipient: Option<String>,
    pub occurred_at: String,
    pub received_at: String,
    pub body_safe_summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_status: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailOutboundRecord {
    pub schema_version: SchemaVersion1,
    pub id: String,
    pub agent_id: String,
    pub status: MailOutboundStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mailbox_role: Option<MailboxRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_authority: Option<MailSendAuthority>,
    /// `Some(None)` is an explicit `null`.
    #[serde(
        default,
        deserialize_with = "nullable::deserialize",
        skip_serializing_if = "Option::is_none"
    )]
    pub owner_email: Option<Option<String>>,
    /// `Some(None)` is an explicit `null`.
    #[serde(
        default,
        deserialize_with = "nullable::deserialize",
        skip_serializing_if = "Option::is_none"
    )]
    pub source: Option<Option<String>>,
    pub from: String,
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub bcc: Vec<String>,
    pub subject: String,
    pub text: String,
    pub actor: MailDecisionActor,
    pub reason: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_mode: Option<MailSendMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_decision: Option<MailAutonomyDecision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<MailOutboundProvider>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_location: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submitted_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_events: Option<Vec<MailOutboundDeliveryEvent>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMailboxRecord {
    pub agent_id: String,
    pub mailbox_id: String,
    pub canonical_address: String,
    pub key_id: String,
    pub public_key_pem: String,
    pub default_placement: MailPlacement,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceGrantRecord {
    pub grant_id: String,
    pub agent_id: String,
    pub owner_email: String,
    pub source: String,
    pub alias_address: String,
    pub key_id: String,
    pub public_key_pem: String,
    pub default_placement: MailPlacement,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailroomRegistry {
    pub schema_version: SchemaVersion1,
    pub domain: String,
    pub mailboxes: Vec<AgentMailboxRecord>,
    pub source_grants: Vec<SourceGrantRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_policies: Option<Vec<MailSenderPolicyRecord>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailEnvelopeInput {
    pub mail_from: String,
    pub rcpt_to: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_address: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailAttachmentSummary {
    pub filename: String,
    pub content_type: String,
    pub size: u64,
}

/// The opened private part of a message. `in_reply_to` and `references` carry the threading headers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivateMailEnvelope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_reply_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub references: Option<Vec<String>>,
    pub from: Vec<String>,
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub subject: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
    pub snippet: String,
    pub attachments: Vec<MailAttachmentSummary>,
    pub untrusted_content_warning: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailIngestProvenance {
    pub schema_version: SchemaVersion1,
    pub kind: MailIngestKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imported_at: Option<String>,
    /// `Some(None)` is an explicit `null`.
    #[serde(
        default,
        deserialize_with = "nullable::deserialize",
        skip_serializing_if = "Option::is_none"
    )]
    pub source_fresh_through: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention_suppressed: Option<bool>,
}

/// Fields shared by both body forms of a stored message.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredMailMessageBase {
    pub schema_version: SchemaVersion1,
    pub id: String,
    pub agent_id: String,
    pub mailbox_id: String,
    pub compartment_kind: MailCompartmentKind,
    pub compartment_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub recipient: String,
    pub envelope: MailEnvelopeInput,
    pub placement: MailPlacement,
    pub trust_reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authentication: Option<MailAuthenticationSummary>,
    pub raw_object: String,
    pub raw_sha256: String,
    pub raw_size: u64,
    pub ingest: MailIngestProvenance,
    pub received_at: String,
}

/// Hosted form: the private envelope is sealed. `body_form` is absent on messages stored before the field existed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredMailMessageEncrypted {
    #[serde(flatten)]
    pub base: StoredMailMessageBase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_form: Option<EncryptedForm>,
    pub private_envelope: EncryptedPayload,
}

/// Harness cache form: the private envelope is held opened.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredMailMessagePlaintext {
    #[serde(flatten)]
    pub base: StoredMailMessageBase,
    pub body_form: PlaintextForm,
    pub private: PrivateMailEnvelope,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum StoredMailMessage {
    Plaintext(StoredMailMessagePlaintext),
    Encrypted(StoredMailMessageEncrypted),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TripParty {
    pub name: String,
    #[serde(
        default,
        rename = "externalId",
        skip_serializing_if = "Option::is_none"
    )]
    pub external_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TripMoney {
    pub value: f64,
    pub currency: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TripEvidence {
    pub message_id: String,
    pub reason: String,
    pub recorded_at: String,
    pub discovery_method: EvidenceDiscoveryMethod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<String>,
}

/// A leg is discriminated by `kind`; each kind uses its own subset of the optional fields, as the schema's `oneOf` lists.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TripLeg {
    pub leg_id: String,
    pub kind: LegKind,
    pub status: LegStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vendor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmation_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub amount: Option<TripMoney>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passengers: Option<Vec<TripParty>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    pub evidence: Vec<TripEvidence>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub city: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_in_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_out_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub departure_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arrival_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flight_number: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_station: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination_station: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub train_number: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operator: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rental_vendor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pickup_location: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dropoff_location: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pickup_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dropoff_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_port: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination_port: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub venue: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub starts_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ends_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TripRecord {
    pub schema_version: SchemaVersion1,
    pub trip_id: String,
    pub agent_id: String,
    pub owner_email: String,
    pub name: String,
    pub status: TripStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_date: Option<String>,
    pub travellers: Vec<TripParty>,
    pub legs: Vec<TripLeg>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTripLedgerRecord {
    pub agent_id: String,
    pub ledger_id: String,
    pub key_id: String,
    pub public_key_pem: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TripLedgerRegistry {
    pub schema_version: SchemaVersion1,
    pub ledgers: Vec<AgentTripLedgerRecord>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ErrorResponse {
    pub ok: OkFalse,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailIngressHealthResponse {
    pub ok: OkTrue,
    pub service: MailIngressService,
    pub domain: String,
    pub mailboxes: u64,
    pub source_grants: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailControlHealthResponse {
    pub ok: OkTrue,
    pub service: MailControlService,
    pub domain: String,
    pub mailboxes: u64,
    pub source_grants: u64,
    pub revision: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailboxEnsureRequest {
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_tag: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailboxRotateKeysRequest {
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_tag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotate_mailbox: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotate_source_grant: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicRegistryRevision {
    pub revision: String,
}

/// `generated_private_keys` is returned exactly once, on the call that created or rotated the key.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailboxEnsureResponse {
    pub ok: OkTrue,
    pub mailbox_address: String,
    /// `None` is an explicit `null`.
    pub source_alias: Option<String>,
    pub added_mailbox: bool,
    pub added_source_grant: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotated_mailbox: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotated_source_grant: Option<bool>,
    pub generated_private_keys: Map<String, Value>,
    pub revision: String,
    pub mailbox: AgentMailboxRecord,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_grant: Option<SourceGrantRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_registry: Option<PublicRegistryRevision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blob_store: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcsEventGridEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub event_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_time: Option<String>,
    pub data: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct AcsEventGridRequest(pub Vec<AcsEventGridEvent>);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AcsEventGridResponse {
    #[serde(rename_all = "camelCase")]
    Validation {
        validation_response: String,
    },
    Accepted {
        ok: OkTrue,
        accepted: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TripControlHealthResponse {
    pub ok: OkTrue,
    pub service: TripControlService,
    pub ledgers: u64,
    pub revision: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerEnsureRequest {
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// `generated_private_key_pem` is returned exactly once, on the call that created the ledger.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerEnsureResponse {
    pub ok: OkTrue,
    pub ledger: AgentTripLedgerRecord,
    pub added: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generated_private_key_pem: Option<String>,
    pub registry_revision: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TripUpsertRequest {
    pub agent_id: String,
    pub trip_id: String,
    pub payload: EncryptedPayload,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TripUpsertResponse {
    pub ok: OkTrue,
    pub trip_id: String,
    pub agent_id: String,
    pub revision: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TripGetRequest {
    pub agent_id: String,
    pub trip_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TripGetResponse {
    pub ok: OkTrue,
    pub trip_id: String,
    pub agent_id: String,
    pub payload: EncryptedPayload,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TripListRequest {
    pub agent_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TripListResponse {
    pub ok: OkTrue,
    pub agent_id: String,
    pub trip_ids: Vec<String>,
}
