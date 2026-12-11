mod kit;

use std::{path::PathBuf, sync::Arc};

use anyhow::Result;
use axum::{Router, routing::get};
use chrono::Utc;
use http::request::Parts;
use rmcp::{
    ErrorData, RoleServer, ServerHandler,
    handler::server::{
        common::Extension,
        skill_catalog::SkillCatalog,
        wrapper::{Json, Parameters},
    },
    model::*,
    schemars::{self, JsonSchema},
    service::RequestContext,
    tool, tool_handler, tool_router,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::kit::{
    audit::{self, AccessKind},
    auth::Auth,
    db::{self, Db},
    events,
    mcp::{self, SessionMode},
    skills,
    spa::{self, SpaAuthConfig},
};

const SERVICE_NAME: &str = "my-service";

const MIGRATIONS: &[&str] = &[
    events::MIGRATION_SQL,
    "CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
    );",
];

#[derive(Clone)]
struct Service {
    db: Db,
    source: String,
    data_dir: PathBuf,
    skills: Option<Arc<SkillCatalog>>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
struct CreateNoteParams {
    /// Short title of the note.
    title: String,
    /// Markdown or plain text body.
    body: String,
}

#[derive(Serialize, JsonSchema)]
struct Note {
    id: String,
    title: String,
    body: String,
    created_by: String,
    created_at: String,
}

#[derive(Serialize, JsonSchema)]
struct Notes {
    notes: Vec<Note>,
}

#[derive(Serialize, JsonSchema)]
struct CreatedNote {
    note: Note,
    event_id: String,
}

#[derive(Serialize, JsonSchema)]
struct BackupResult {
    path: String,
    size_bytes: u64,
}

#[tool_handler]
impl ServerHandler for Service {
    fn get_info(&self) -> ServerConfig {
        let caps = if self.skills.is_some() {
            ServerCapabilities::builder()
                .enable_tools()
                .enable_resources()
                .enable_skills_with_directory_read()
                .build()
        } else {
            ServerCapabilities::builder().enable_tools().build()
        };
        ServerConfig::new(caps)
            .with_server_info(Implementation::new(SERVICE_NAME, env!("CARGO_PKG_VERSION")))
            .with_instructions("Single-tenant mstack MCP service backed by embedded Turso.")
    }

    async fn list_skills(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListSkillsResult, ErrorData> {
        Ok(self
            .skills
            .as_ref()
            .map_or_else(ListSkillsResult::default, |s| s.list_skills()))
    }

    async fn get_skill(
        &self,
        request: GetSkillRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<GetSkillResult, ErrorData> {
        self.skills
            .as_ref()
            .ok_or_else(|| ErrorData::resource_not_found(request.uri.clone(), None))?
            .get_skill(&request.uri)
    }

    async fn read_resource_directory(
        &self,
        request: ReadResourceDirectoryRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceDirectoryResult, ErrorData> {
        self.skills
            .as_ref()
            .ok_or_else(|| ErrorData::resource_not_found(request.uri.clone(), None))?
            .read_resource_directory(&request.uri)
    }

    async fn list_resources(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, ErrorData> {
        let items = self
            .skills
            .as_ref()
            .map_or_else(Vec::new, |s| s.resources());
        Ok(ListResourcesResult::with_all_items(items))
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, ErrorData> {
        self.skills
            .as_ref()
            .and_then(|s| s.read_resource(&request.uri))
            .map(Into::into)
            .ok_or_else(|| ErrorData::resource_not_found(request.uri, None))
    }
}

#[tool_router]
impl Service {
    #[tool(
        description = "List all notes stored in the embedded Turso database.",
        annotations(read_only_hint = true)
    )]
    async fn notes_list(
        &self,
        Extension(parts): Extension<Parts>,
    ) -> Result<Json<Notes>, ErrorData> {
        let (_caller, call) = audit::begin(SERVICE_NAME, "notes_list", AccessKind::Read, &parts)?;
        call.run(async {
            let conn = self.db.connect().map_err(mcp::internal)?;
            let mut rows = conn
                .query(
                    "SELECT id, title, body, created_by, created_at FROM notes ORDER BY created_at DESC",
                    (),
                )
                .await
                .map_err(mcp::internal)?;
            let mut notes = Vec::new();
            while let Some(row) = rows.next().await.map_err(mcp::internal)? {
                notes.push(Note {
                    id: row.get(0).map_err(mcp::internal)?,
                    title: row.get(1).map_err(mcp::internal)?,
                    body: row.get(2).map_err(mcp::internal)?,
                    created_by: row.get(3).map_err(mcp::internal)?,
                    created_at: row.get(4).map_err(mcp::internal)?,
                });
            }
            Ok(Json(Notes { notes }))
        })
        .await
    }

    #[tool(
        description = "Create a note and emit a signed pub/sub event (service.note.created).",
        annotations(destructive_hint = false)
    )]
    async fn note_create(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<CreateNoteParams>,
    ) -> Result<Json<CreatedNote>, ErrorData> {
        let (caller, call) = audit::begin(SERVICE_NAME, "note_create", AccessKind::Write, &parts)?;
        let id = Uuid::new_v4().to_string();
        let mut call = call.with_args(&params);
        call.set_target(&id);

        call.run(async {
            let now = Utc::now().to_rfc3339();
            let conn = self.db.connect().map_err(mcp::internal)?;

            let emitted = db::transaction(&conn, mcp::internal, || async {
                conn.execute(
                    "INSERT INTO notes (id, title, body, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                    (
                        id.as_str(),
                        params.title.as_str(),
                        params.body.as_str(),
                        caller.sub.as_str(),
                        now.as_str(),
                    ),
                )
                .await
                .map_err(mcp::internal)?;
                events::emit(
                    &conn,
                    &self.source,
                    "service.note.created",
                    Some(&caller.sub),
                    json!({ "note_id": id, "title": params.title }),
                )
                .await
                .map_err(mcp::internal)
            })
            .await?;

            Ok(Json(CreatedNote {
                note: Note {
                    id,
                    title: params.title,
                    body: params.body,
                    created_by: caller.sub.clone(),
                    created_at: now,
                },
                event_id: emitted.id,
            }))
        })
        .await
    }

    #[tool(
        description = "Create a consistent online Turso backup snapshot using VACUUM INTO.",
        annotations(read_only_hint = false)
    )]
    async fn backup_snapshot(
        &self,
        Extension(parts): Extension<Parts>,
    ) -> Result<Json<BackupResult>, ErrorData> {
        let (_caller, call) =
            audit::begin(SERVICE_NAME, "backup_snapshot", AccessKind::Admin, &parts)?;
        // When paired with mstack-hub signed role claims, enforce explicit role guards:
        // call.require_role(&["admin"])?;
        call.run(async {
            let ts = Utc::now().format("%Y%m%dT%H%M%SZ");
            let dest = self.data_dir.join("backups").join(format!("snap-{ts}.db"));
            let size_bytes = self.db.backup_to(&dest).await.map_err(mcp::internal)?;
            Ok(Json(BackupResult {
                path: dest.display().to_string(),
                size_bytes,
            }))
        })
        .await
    }
}

fn env(name: &str, default: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| default.into())
}

#[tokio::main]
async fn main() -> Result<()> {
    mcp::init_tracing("my_service=info,warn");

    let data_dir = PathBuf::from(env("MSTACK_DATA_DIR", "./data"));
    let db = Db::open(&data_dir.join("app.db").to_string_lossy()).await?;
    db.migrate(MIGRATIONS).await?;

    let skills_dir = env("MSTACK_SKILLS_DIR", "./skills");
    let catalog = skills::load(&skills_dir)?;
    if let Some(ref c) = catalog {
        tracing::info!(count = c.skills().len(), dir = %skills_dir, "loaded MCP skills");
    }

    let base_url = env("MSTACK_URL", "http://localhost:3080");
    let issuers: Vec<String> = env("AUTH_ISSUERS", "http://localhost:3081/api/auth")
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let host = env("HOST", "0.0.0.0");
    let port = env("PORT", "3080");

    let http = mcp::http_client()?;
    if let (Ok(url), Ok(secret)) = (
        std::env::var("MSTACK_EVENT_URL"),
        std::env::var("MSTACK_EVENT_SECRET"),
    ) && !url.is_empty()
    {
        events::spawn_worker(db.clone(), http.clone(), url, secret);
    }

    let mode = match env("MSTACK_SESSION_MODE", "stateless").as_str() {
        "stateful" => SessionMode::Stateful,
        _ => SessionMode::Stateless,
    };

    let auth = Auth::new(SERVICE_NAME, &base_url, issuers.clone(), http.clone());
    let svc_db = db.clone();
    let svc_source = base_url.clone();
    let svc_dir = data_dir.clone();
    let mcp_routes = mcp::mcp_router(&base_url, auth, mode, move || {
        Ok(Service {
            db: svc_db.clone(),
            source: svc_source.clone(),
            data_dir: svc_dir.clone(),
            skills: catalog.clone(),
        })
    })?;

    let hostname = std::fs::read_to_string("/etc/hostname")
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| "local".into());

    let mut app = Router::new()
        .route(
            "/health",
            get(move || {
                let hostname = hostname.clone();
                async move { axum::Json(json!({ "ok": true, "host": hostname })) }
            }),
        )
        .merge(mcp_routes);

    let web_dir = PathBuf::from(env("MSTACK_WEB_DIR", "./web/dist"));
    if let Some(first_issuer) = issuers.first() {
        let web_client_id = std::env::var("MSTACK_WEB_CLIENT_ID").ok();
        let spa_auth = SpaAuthConfig::from_issuer_entry(
            SERVICE_NAME,
            &base_url,
            first_issuer,
            web_client_id,
            http,
        );
        app = app.merge(spa::auth_router(spa_auth));
    }
    let theme_css = std::env::var("MSTACK_THEME_CSS")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    app = app.merge(spa::theme_router(theme_css));
    if let Some(spa_routes) = spa::router_if_present(&web_dir) {
        tracing::info!(dir = %web_dir.display(), "serving embedded Vite SPA");
        app = app.merge(spa_routes);
    }

    mcp::serve(&host, &port, app).await
}
