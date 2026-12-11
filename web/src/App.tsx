import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Database, LogIn, LogOut, Plus, ShieldCheck } from "lucide-react";

import {
  ApiError,
  createBackup,
  createNote,
  getAccessToken,
  getHealth,
  listNotes,
  logout,
} from "@/api/mcp";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

export function App() {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");

  const health = useQuery({
    queryKey: ["health"],
    queryFn: getHealth,
  });

  const session = useQuery({
    queryKey: ["session"],
    queryFn: () => getAccessToken(),
    retry: false,
  });

  const signedIn = Boolean(session.data);

  const notes = useQuery({
    queryKey: ["notes"],
    queryFn: listNotes,
    enabled: signedIn,
    retry: false,
  });

  const createMutation = useMutation({
    mutationFn: () => createNote(title.trim(), body.trim()),
    onSuccess: () => {
      setTitle("");
      setBody("");
      void queryClient.invalidateQueries({ queryKey: ["notes"] });
    },
  });

  const backupMutation = useMutation({
    mutationFn: createBackup,
  });

  const logoutMutation = useMutation({
    mutationFn: logout,
    onSuccess: () => {
      queryClient.setQueryData(["session"], null);
      queryClient.removeQueries({ queryKey: ["notes"] });
    },
  });

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    createMutation.mutate();
  }

  const errorMessage =
    (createMutation.error instanceof ApiError && createMutation.error.message) ||
    (backupMutation.error instanceof ApiError && backupMutation.error.message) ||
    (notes.error instanceof ApiError && notes.error.message) ||
    null;

  return (
    <div className="mx-auto flex min-h-screen max-w-3xl flex-col gap-6 px-6 py-10">
      <header className="flex items-center justify-between border-b pb-4">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg border bg-card">
            <ShieldCheck className="h-4 w-4" />
          </div>
          <div>
            <h1 className="text-base font-semibold tracking-tight">mstack service</h1>
            <p className="text-xs text-muted-foreground">
              Single-container Rust MCP + embedded Turso + Vite SPA
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Badge>{health.data?.ok ? `healthy · ${health.data.host}` : "checking…"}</Badge>
          {signedIn && (
            <Button
              variant="ghost"
              onClick={() => logoutMutation.mutate()}
              disabled={logoutMutation.isPending}
            >
              <LogOut className="h-4 w-4" />
              Sign out
            </Button>
          )}
        </div>
      </header>

      {!session.isLoading && !signedIn ? (
        <Card className="flex flex-col items-start gap-4 p-6">
          <div className="space-y-1">
            <h2 className="text-sm font-semibold">Sign in with OAuth 2.1</h2>
            <p className="text-sm text-muted-foreground">
              Authenticate via your mstack auth server. Access tokens stay in memory; refresh tokens
              stay HttpOnly on the Rust server.
            </p>
          </div>
          <a
            href="/auth/login"
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <LogIn className="h-4 w-4" />
            Sign in
          </a>
        </Card>
      ) : (
        <>
          <Card className="p-5">
            <form onSubmit={handleSubmit} className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">New note</h2>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => backupMutation.mutate()}
                  disabled={backupMutation.isPending}
                >
                  <Database className="h-3.5 w-3.5" />
                  {backupMutation.isPending ? "Snapshotting…" : "Backup snapshot"}
                </Button>
              </div>
              <Input
                placeholder="Title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                required
              />
              <Textarea
                placeholder="Markdown or plain text…"
                value={body}
                onChange={(e) => setBody(e.target.value)}
              />
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground">
                  Calls same-origin <code>POST /mcp</code> (<code>note_create</code>)
                </span>
                <Button type="submit" disabled={createMutation.isPending || !title.trim()}>
                  <Plus className="h-4 w-4" />
                  {createMutation.isPending ? "Saving…" : "Save note"}
                </Button>
              </div>
            </form>
          </Card>

          {backupMutation.data && (
            <Card className="p-4 text-xs text-muted-foreground">
              Backup written to <code>{backupMutation.data.path}</code> (
              {backupMutation.data.size_bytes} bytes)
            </Card>
          )}

          {errorMessage && (
            <Card className="border-destructive/50 p-4 text-sm text-destructive">
              {errorMessage}
            </Card>
          )}

          <section className="space-y-3">
            <h2 className="text-sm font-semibold">
              Notes {notes.data ? `(${notes.data.notes.length})` : ""}
            </h2>
            {notes.isLoading ? (
              <p className="text-sm text-muted-foreground">Loading notes…</p>
            ) : notes.data?.notes.length === 0 ? (
              <Card className="p-6 text-sm text-muted-foreground">
                No notes yet. Create one above or call <code>note_create</code> from your MCP
                client.
              </Card>
            ) : (
              <div className="space-y-2.5">
                {notes.data?.notes.map((note) => (
                  <Card key={note.id} className="space-y-1 p-4">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-sm font-medium">{note.title}</h3>
                      <span className="text-xs text-muted-foreground">
                        {new Date(note.created_at).toLocaleString()}
                      </span>
                    </div>
                    {note.body && (
                      <p className="whitespace-pre-wrap text-sm text-muted-foreground">
                        {note.body}
                      </p>
                    )}
                  </Card>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
