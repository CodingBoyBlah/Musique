//! Sidebar pins. Add and remove are per row, never "replace the whole list":
//! a stale or empty list on the way in cannot wipe anything.

use crate::errors::AppError;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

#[derive(Debug, Clone, PartialEq, sqlx::FromRow, Serialize, Deserialize)]
pub struct Pin {
    pub id:        String,
    #[serde(rename = "type")]
    #[sqlx(rename = "kind")]
    pub kind:      String,
    pub name:      String,
    pub image_url: Option<String>,
}

pub fn valid_kind(kind: &str) -> bool {
    matches!(kind, "playlist" | "album")
}

/// The owner's pins in the order they were pinned.
pub async fn list(pool: &SqlitePool, owner: &str) -> Result<Vec<Pin>, AppError> {
    Ok(sqlx::query_as::<_, Pin>(
        "SELECT id, kind, name, image_url FROM pins WHERE owner = ? ORDER BY pinned_at, rowid",
    )
    .bind(owner)
    .fetch_all(pool)
    .await?)
}

/// Pins `pin`, or refreshes its name and cover when it already is; it keeps its place.
pub async fn upsert(pool: &SqlitePool, owner: &str, pin: &Pin) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO pins (owner, id, kind, name, image_url, pinned_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner, id) DO UPDATE SET
           kind = excluded.kind,
           name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE pins.name END,
           image_url = COALESCE(excluded.image_url, pins.image_url)",
    )
    .bind(owner)
    .bind(&pin.id)
    .bind(&pin.kind)
    .bind(&pin.name)
    .bind(&pin.image_url)
    .bind(super::now_ms())
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn remove(pool: &SqlitePool, owner: &str, id: &str) -> Result<(), AppError> {
    sqlx::query("DELETE FROM pins WHERE owner = ? AND id = ?")
        .bind(owner)
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pin(id: &str) -> Pin {
        Pin { id: id.into(), kind: "playlist".into(), name: format!("name {id}"), image_url: None }
    }

    #[sqlx::test]
    async fn pins_are_per_owner_and_ordered(pool: SqlitePool) {
        upsert(&pool, "spotify:a", &pin("p1")).await.unwrap();
        upsert(&pool, "spotify:a", &pin("p2")).await.unwrap();
        upsert(&pool, "apple:b", &pin("p3")).await.unwrap();
        let a = list(&pool, "spotify:a").await.unwrap();
        assert_eq!(a.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["p1", "p2"]);
        assert_eq!(list(&pool, "apple:b").await.unwrap().len(), 1);
        assert!(list(&pool, "spotify:nobody").await.unwrap().is_empty());
    }

    #[sqlx::test]
    async fn repin_keeps_place_and_known_metadata(pool: SqlitePool) {
        upsert(&pool, "o", &Pin { image_url: Some("cover".into()), ..pin("p1") }).await.unwrap();
        upsert(&pool, "o", &pin("p2")).await.unwrap();
        // a re-pin with less known about it must not blank the name or cover
        upsert(&pool, "o", &Pin { name: String::new(), ..pin("p1") }).await.unwrap();
        let pins = list(&pool, "o").await.unwrap();
        assert_eq!(pins[0].id, "p1");
        assert_eq!(pins[0].name, "name p1");
        assert_eq!(pins[0].image_url.as_deref(), Some("cover"));
    }

    #[sqlx::test]
    async fn remove_takes_only_that_pin(pool: SqlitePool) {
        upsert(&pool, "o", &pin("p1")).await.unwrap();
        upsert(&pool, "o", &pin("p2")).await.unwrap();
        upsert(&pool, "other", &pin("p1")).await.unwrap();
        remove(&pool, "o", "p1").await.unwrap();
        assert_eq!(list(&pool, "o").await.unwrap(), vec![pin("p2")]);
        assert_eq!(list(&pool, "other").await.unwrap().len(), 1);
    }
}
