//! What a support report may say about a failure.

use talaris_core::plain::{Detail, DetailCause, Plain};

/// Intent: a support report names the cause and the Windows number, and only for
/// a failure the person cannot fix.
#[test]
fn only_a_failure_with_no_fix_carries_a_detail() {
    let from = |code| Plain::from(std::io::Error::from_raw_os_error(code)).detail();
    assert_eq!(
        from(3),
        Some(Detail::new(DetailCause::FileMissing, Some(3)))
    );
    for fixable in [5, 32, 112] {
        assert_eq!(from(fixable), None, "{fixable}");
    }
    let general = Some(Detail::new(DetailCause::Unknown, None));
    assert_eq!(Plain::general().detail(), general);
}
