use super::*;

// Intent: (the user's plan, "redraw only the passage that changed") job-changed events say which
// edit caused them, so Review can skip its own. The page reads these names.
#[test]
fn a_job_change_names_the_command_that_caused_it_and_only_while_it_runs() {
    let event = || {
        serde_json::to_value(JobChanged {
            job_id: "one",
            by: cause(),
        })
        .unwrap()
    };
    let during = caused_by(
        Some(Cause {
            window: "review".into(),
            command: "add_highlight".into(),
        }),
        event,
    );
    assert_eq!(
        during,
        serde_json::json!({"jobId": "one", "by": {"window": "review", "command": "add_highlight"}})
    );
    assert_eq!(event(), serde_json::json!({"jobId": "one", "by": null}));
}
