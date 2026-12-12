use crate::db::repos::pins::{self, Pin};
use crate::{errors::AppError, state::AppState};
use tauri::State;

fn check_owner(owner: &str) -> Result<(), AppError> {
    // "<provider>:<user id>", both halves present
    match owner.split_once(':') {
        Some((p, u)) if !p.is_empty() && !u.is_empty() => Ok(()),
        _ => Err(AppError::InvalidInput(format!("bad pin owner {owner:?}"))),
    }
}

#[tauri::command]
pub async fn pins_list(owner: String, state: State<'_, AppState>) -> Result<Vec<Pin>, AppError> {
    check_owner(&owner)?;
    pins::list(&state.db, &owner).await
}

#[tauri::command]
pub async fn pins_add(owner: String, pin: Pin, state: State<'_, AppState>) -> Result<(), AppError> {
    check_owner(&owner)?;
    if pin.id.is_empty() || !pins::valid_kind(&pin.kind) {
        return Err(AppError::InvalidInput(format!("cannot pin {} {:?}", pin.kind, pin.id)));
    }
    pins::upsert(&state.db, &owner, &pin).await
}

#[tauri::command]
pub async fn pins_remove(owner: String, id: String, state: State<'_, AppState>) -> Result<(), AppError> {
    check_owner(&owner)?;
    pins::remove(&state.db, &owner, &id).await
}
