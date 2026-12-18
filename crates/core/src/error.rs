use std::fmt;

use crate::protocol::CoreErrorCode;

/// A request-handling failure, classified by what the caller can do about it.
/// The text is for people and stays compatible with the pre-enum messages;
/// `code` is the stable machine-readable classification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CoreError {
    InvalidArgs(String),
    UnknownMethod(String),
    NotFound(String),
    Locked(String),
    Unavailable(String),
    InvalidRules(String),
    PolicyRejected(String),
    NetworkUnavailable(String),
    SubmissionBlocked(String),
    Storage(String),
    Io(String),
    Execution(String),
}

impl CoreError {
    pub fn code(&self) -> CoreErrorCode {
        match self {
            Self::InvalidArgs(_) => CoreErrorCode::InvalidArgs,
            Self::UnknownMethod(_) => CoreErrorCode::UnknownMethod,
            Self::NotFound(_) => CoreErrorCode::NotFound,
            Self::Locked(_) => CoreErrorCode::Locked,
            Self::Unavailable(_) => CoreErrorCode::Unavailable,
            Self::InvalidRules(_) => CoreErrorCode::InvalidRules,
            Self::PolicyRejected(_) => CoreErrorCode::PolicyRejected,
            Self::NetworkUnavailable(_) => CoreErrorCode::NetworkUnavailable,
            Self::SubmissionBlocked(_) => CoreErrorCode::SubmissionBlocked,
            Self::Storage(_) => CoreErrorCode::Storage,
            Self::Io(_) => CoreErrorCode::Io,
            Self::Execution(_) => CoreErrorCode::Execution,
        }
    }
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownMethod(method) => write!(f, "unknown method \"{method}\""),
            Self::InvalidArgs(message)
            | Self::NotFound(message)
            | Self::Locked(message)
            | Self::Unavailable(message)
            | Self::InvalidRules(message)
            | Self::PolicyRejected(message)
            | Self::NetworkUnavailable(message)
            | Self::SubmissionBlocked(message)
            | Self::Storage(message)
            | Self::Io(message)
            | Self::Execution(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for CoreError {}

#[cfg(test)]
mod tests {
    use super::*;

    fn wire_code(error: CoreError) -> String {
        serde_json::to_value(error.code())
            .unwrap()
            .as_str()
            .unwrap()
            .to_owned()
    }

    #[test]
    fn error_codes_match_the_protocol_schema() {
        let schema: serde_json::Value = serde_json::from_str(include_str!(
            "../../../packages/protocol/schema/core-protocol.v1.json"
        ))
        .unwrap();
        let schema_codes: Vec<String> = schema["$defs"]["CoreErrorCode"]["enum"]
            .as_array()
            .unwrap()
            .iter()
            .map(|code| code.as_str().unwrap().to_owned())
            .collect();
        let core_codes = vec![
            wire_code(CoreError::InvalidArgs(String::new())),
            wire_code(CoreError::UnknownMethod(String::new())),
            wire_code(CoreError::NotFound(String::new())),
            wire_code(CoreError::Locked(String::new())),
            wire_code(CoreError::Unavailable(String::new())),
            wire_code(CoreError::InvalidRules(String::new())),
            wire_code(CoreError::PolicyRejected(String::new())),
            wire_code(CoreError::NetworkUnavailable(String::new())),
            wire_code(CoreError::SubmissionBlocked(String::new())),
            wire_code(CoreError::Storage(String::new())),
            wire_code(CoreError::Io(String::new())),
            wire_code(CoreError::Execution(String::new())),
        ];
        assert_eq!(schema_codes, core_codes);
    }
}
