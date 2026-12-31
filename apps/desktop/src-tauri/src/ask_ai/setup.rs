use super::*;

pub(super) fn set_up_marker(app: AiApp) -> String {
    format!("ask-ai-{}", app.slug())
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Serialize)]
pub struct SignInDto {
    app: AiApp,
    failed: Option<Failed>,
}

struct SignIn {
    id: u64,
    app: AiApp,
    failed: Option<Failed>,
}

/// All interviews share one sign-in. A failure stays visible until the next action.
#[derive(Default)]
pub struct SignInSlot(Mutex<Option<SignIn>>);

impl SignInSlot {
    fn lock(&self) -> std::sync::MutexGuard<'_, Option<SignIn>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn start(&self, app: AiApp) -> u64 {
        let id = next_id();
        *self.lock() = Some(SignIn {
            id,
            app,
            failed: None,
        });
        id
    }

    fn cancel(&self) {
        *self.lock() = None;
    }

    fn finish(&self, id: u64, came: Result<(), Failed>, marker: &Path) -> bool {
        let mut slot = self.lock();
        let Some(waiting) = slot.as_mut().filter(|s| s.id == id) else {
            return false;
        };
        match came.and_then(|()| std::fs::write(marker, "").map_err(|_| Failed::Other)) {
            Ok(()) => {
                *slot = None;
                true
            }
            Err(why) => {
                waiting.failed = Some(why);
                false
            }
        }
    }

    pub fn try_is_idle(&self) -> bool {
        self.0
            .try_lock()
            .is_ok_and(|slot| slot.as_ref().is_none_or(|s| s.failed.is_some()))
    }

    pub(super) fn status(&self) -> Option<SignInDto> {
        self.lock().as_ref().map(|s| SignInDto {
            app: s.app,
            failed: s.failed.clone(),
        })
    }

    pub(super) fn forget_failed(&self) {
        self.lock().take_if(|s| s.failed.is_some());
    }
}

/// Starts the company's own sign-in and returns; the status says how it goes.
#[tauri::command(async)]
pub fn ask_sign_in(
    handle: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    app: AiApp,
) -> Result<(), String> {
    let company = app.company().ok_or("That app has no sign-in here")?;
    let program = inside::find(company).ok_or("no_app")?;
    if !online() {
        return Err("offline".into());
    }
    let marker = state.app_root.join(set_up_marker(app));
    let id = state.asks.sign_in.start(app);
    std::thread::spawn(move || {
        let state = handle.state::<AppState>();
        let sign_in = &state.asks.sign_in;
        let folder = std::env::temp_dir().join(format!("talaris-sign-in-{id}"));
        // Another press or Cancel takes the place of this wait.
        let cancelled = || sign_in.lock().as_ref().is_none_or(|s| s.id != id);
        let page = |page: &str| {
            // A debug build pointed at a stand-in has no page to show.
            #[cfg(debug_assertions)]
            if std::env::var_os("TALARIS_CODEX").is_some() {
                return Ok(());
            }
            open(page).map_err(|_| ())
        };
        let came = std::fs::create_dir(&folder)
            .map_err(|_| Failed::Other)
            .and_then(|()| inside::sign_in(company, &program, &folder, &page, &cancelled));
        let _ = std::fs::remove_dir_all(&folder);
        // Notify only after finish releases the slot: a notification reads it.
        if sign_in.finish(id, came, &marker) {
            state.asks.signed_in(app.name());
        }
        state.asks.notify(&job_id);
    });
    Ok(())
}

#[tauri::command]
pub async fn ask_cancel_sign_in(
    state: State<'_, AppState>,
    job_id: String,
) -> Result<AskStatusDto, String> {
    state.asks.sign_in.cancel();
    status(&state, &job_id, None)
}

/// The student chose this app for this PC.
#[tauri::command(async)]
pub fn ask_use(state: State<'_, AppState>, app: AiApp) -> Result<(), String> {
    if app.company().is_none() {
        return Err("That app needs no setting up".into());
    }
    state.asks.sign_in.forget_failed();
    std::fs::write(state.app_root.join(set_up_marker(app)), "").map_err(|e| e.to_string())
}

/// The company's own page for its program, in the student's browser.
#[tauri::command(async)]
pub fn ask_get_program(app: AiApp) -> Result<(), String> {
    let page = match app.company() {
        Some(Company::Anthropic) => "https://code.claude.com/docs/en/setup",
        Some(Company::OpenAi) => "https://developers.openai.com/codex/cli",
        Some(Company::Google) => "https://antigravity.google/download",
        None => return Err("That app has no program to get".into()),
    };
    open(page).map_err(|_| "The page did not open".into())
}

/// Windows' own reading of its connection. Talaris opens none to find out.
pub(super) fn online() -> bool {
    // A debug build can be told it is offline, to try the draft without
    // unplugging the PC.
    #[cfg(debug_assertions)]
    if std::env::var_os("TALARIS_OFFLINE_FILE").is_some_and(|file| Path::new(&file).exists()) {
        return false;
    }
    use windows::Networking::Connectivity::{NetworkConnectivityLevel, NetworkInformation};
    match NetworkInformation::GetInternetConnectionProfile() {
        Ok(profile) => profile.GetNetworkConnectivityLevel().map_or(true, |level| {
            level == NetworkConnectivityLevel::InternetAccess
        }),
        Err(_) => false,
    }
}

pub(super) fn open(target: &str) -> Result<(), String> {
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    use windows::core::{HSTRING, w};

    let result = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            &HSTRING::from(target),
            None,
            None,
            SW_SHOWNORMAL,
        )
    };
    // ShellExecute reports failure as a number of 32 or less.
    if result.0 as isize > 32 {
        Ok(())
    } else {
        Err("It did not open".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Tray trimming must wait for Ask AI sign-in, not for a failure to be dismissed.
    #[test]
    fn app_state_try_is_idle_tracks_sign_in_and_contention() {
        let home = tempfile::tempdir().unwrap();
        let state = AppState::new(home.path().to_path_buf());
        let sign_in = &state.asks.sign_in;
        assert!(state.try_is_idle());

        let app = AiApp::Chatgpt;
        let marker = home.path().join(set_up_marker(app));
        let id = sign_in.start(app);
        assert!(!state.try_is_idle());
        sign_in.finish(id, Err(Failed::Other), &marker);
        assert!(state.try_is_idle());

        let id = sign_in.start(app);
        assert!(!state.try_is_idle());
        sign_in.finish(id, Ok(()), &marker);
        assert!(state.try_is_idle());

        sign_in.start(app);
        sign_in.cancel();
        {
            let _held = sign_in.lock();
            assert!(!state.try_is_idle());
        }
        assert!(state.try_is_idle());
    }
}
