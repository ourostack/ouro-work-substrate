//! Behavioral helpers that must agree with `packages/work-protocol/src/mail.ts`. The shared
//! `fixtures/behavior.v1.json` vectors are asserted by both the TypeScript and the Rust suites.

use serde::{Deserialize, Serialize};

use crate::types::{
    MailAuthenticationState, MailAuthenticationSummary, MailClassification, MailCompartmentKind,
    MailPlacement, MailSenderPolicyAction, MailSenderPolicyMatch, MailSenderPolicyRecord,
    SenderPolicyMatchKind,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvalidEmailAddress(pub String);

impl std::fmt::Display for InvalidEmailAddress {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Invalid email address: {}", self.0)
    }
}

impl std::error::Error for InvalidEmailAddress {}

/// A mailbox address as resolved from the registry: which agent and compartment it belongs to.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedMailAddress {
    pub address: String,
    pub agent_id: String,
    pub mailbox_id: String,
    pub compartment_kind: MailCompartmentKind,
    pub compartment_id: String,
    pub key_id: String,
    pub public_key_pem: String,
    pub default_placement: MailPlacement,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant_id: Option<String>,
}

/// The envelope's threading fields, as `mailThreadingHeaders` produces them.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadingHeaders {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_reply_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub references: Option<Vec<String>>,
}

/// `References` as a parsed header may be one whitespace-separated string or already a list.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(untagged)]
pub enum RawReferences {
    One(String),
    Many(Vec<String>),
}

/// Normalizes In-Reply-To and References into the envelope's threading fields, dropping blanks.
pub fn mail_threading_headers(
    in_reply_to: Option<&str>,
    references: Option<&RawReferences>,
) -> ThreadingHeaders {
    let in_reply_to = in_reply_to
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let references: Vec<String> = match references {
        Some(RawReferences::One(text)) => text.split_whitespace().map(str::to_owned).collect(),
        Some(RawReferences::Many(items)) => items
            .iter()
            .map(|item| item.trim())
            .filter(|item| !item.is_empty())
            .map(str::to_owned)
            .collect(),
        None => Vec::new(),
    };
    ThreadingHeaders {
        in_reply_to,
        references: (!references.is_empty()).then_some(references),
    }
}

fn is_address_char(c: char) -> bool {
    !c.is_whitespace() && c != '<' && c != '>'
}

/// Lowercases an address, unwraps `Name <addr>` / `<addr>`, and rejects anything that is not `local@domain.tld`.
pub fn normalize_mail_address(address: &str) -> Result<String, InvalidEmailAddress> {
    let lowered = address.trim().to_lowercase();
    let trimmed = lowered.strip_prefix('<').unwrap_or(&lowered);
    let trimmed = trimmed.strip_suffix('>').unwrap_or(trimmed);

    let body = trimmed.strip_suffix('>').unwrap_or(trimmed);
    let run_start = body
        .char_indices()
        .rev()
        .take_while(|(_, c)| is_address_char(*c))
        .last()
        .map_or(body.len(), |(i, _)| i);
    let run = &body[run_start..];
    let has_inner_at = run
        .char_indices()
        .any(|(i, c)| c == '@' && i > 0 && i + 1 < run.len());
    let candidate = if has_inner_at { run } else { trimmed };

    if is_plain_address(candidate) {
        Ok(candidate.to_owned())
    } else {
        Err(InvalidEmailAddress(address.to_owned()))
    }
}

fn is_plain_address(value: &str) -> bool {
    if value.chars().any(char::is_whitespace) {
        return false;
    }
    let mut parts = value.split('@');
    let (Some(local), Some(domain), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    !local.is_empty()
        && domain
            .char_indices()
            .any(|(i, c)| c == '.' && i > 0 && i + 1 < domain.len())
}

/// A DMARC failure, or SPF and DKIM both failing, is an authentication failure.
pub fn mail_authentication_failed(authentication: Option<&MailAuthenticationSummary>) -> bool {
    authentication.is_some_and(|auth| {
        auth.dmarc == MailAuthenticationState::Fail
            || (auth.spf == MailAuthenticationState::Fail
                && auth.dkim == MailAuthenticationState::Fail)
    })
}

fn policy_scope_applies(policy: &MailSenderPolicyRecord, resolved: &ResolvedMailAddress) -> bool {
    if policy.agent_id != resolved.agent_id {
        return false;
    }
    if policy.scope == "all" {
        return true;
    }
    let kind = match resolved.compartment_kind {
        MailCompartmentKind::Native => "native",
        MailCompartmentKind::Delegated => "delegated",
    };
    policy.scope == kind
        || policy.scope == format!("source:{}", resolved.source.as_deref().unwrap_or(""))
}

fn policy_match_applies(
    matcher: &MailSenderPolicyMatch,
    sender: &str,
    resolved: &ResolvedMailAddress,
) -> bool {
    let normalized_sender = if sender.trim().is_empty() {
        Some(String::new())
    } else {
        normalize_mail_address(sender).ok()
    };
    match matcher.kind {
        SenderPolicyMatchKind::Source => resolved.source.as_deref() == Some(matcher.value.as_str()),
        SenderPolicyMatchKind::Email => {
            match (normalized_sender, normalize_mail_address(&matcher.value)) {
                (Some(sender), Ok(value)) => sender == value,
                _ => false,
            }
        }
        SenderPolicyMatchKind::Domain => {
            let domain = normalized_sender
                .as_deref()
                .and_then(|s| s.split('@').nth(1))
                .unwrap_or("");
            domain == matcher.value.trim().to_lowercase().trim_start_matches('@')
        }
        SenderPolicyMatchKind::Thread => false,
    }
}

/// Decides where inbound mail lands. Native mail that fails authentication is quarantined before any sender policy is
/// read, so a spoofed address cannot ride an allow policy into the imbox. Delegated mail arrives forwarded, which breaks
/// SPF by design, so it keeps its grant's placement.
pub fn classify_resolved_mail_placement(
    sender_policies: &[MailSenderPolicyRecord],
    resolved: &ResolvedMailAddress,
    sender: &str,
    authentication: Option<&MailAuthenticationSummary>,
) -> MailClassification {
    let carried = || authentication.cloned();
    if resolved.compartment_kind == MailCompartmentKind::Native
        && mail_authentication_failed(authentication)
    {
        return MailClassification {
            placement: MailPlacement::Quarantine,
            trust_reason: "mail authentication failed".to_owned(),
            candidate: false,
            authentication: carried(),
        };
    }

    let policy = sender_policies.iter().find(|candidate| {
        policy_scope_applies(candidate, resolved)
            && policy_match_applies(&candidate.matcher, sender, resolved)
    });

    if let Some(policy) = policy {
        let placement = match policy.action {
            MailSenderPolicyAction::Allow => MailPlacement::Imbox,
            MailSenderPolicyAction::Discard => MailPlacement::Discarded,
            MailSenderPolicyAction::Quarantine => MailPlacement::Quarantine,
        };
        return MailClassification {
            placement,
            trust_reason: format!("sender policy {}: {}", policy.policy_id, policy.reason),
            candidate: false,
            authentication: carried(),
        };
    }

    if resolved.compartment_kind == MailCompartmentKind::Delegated {
        return MailClassification {
            placement: resolved.default_placement,
            trust_reason: format!(
                "delegated source grant {}",
                resolved
                    .source
                    .as_deref()
                    .unwrap_or(&resolved.compartment_id)
            ),
            candidate: false,
            authentication: carried(),
        };
    }

    MailClassification {
        placement: MailPlacement::Screener,
        trust_reason: "native agent mailbox sender needs screener decision".to_owned(),
        candidate: true,
        authentication: carried(),
    }
}
