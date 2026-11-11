import { createEffect, createResource, For, Match, onCleanup, Show, Switch } from "solid-js"
import { duration, fmt, statusClass, statusLabel } from "./time.js"
import { message, openSession } from "./rpc.js"
import type { Env, Job, JobChange, JobEvent, JobSnapshot, Notify, Run } from "./types.js"

const n = (x: number) => x.toLocaleString()

type Entry = { at: number; key: string } & ({ type: "run"; run: Run } | { type: "event"; event: JobEvent })

const FIELD: Record<string, string> = {
  name: "Name",
  enabled: "Status",
  schedule: "Schedule",
  prompt: "Prompt",
  directory: "Directory",
  agent: "Agent",
  model: "Model",
  notify: "Notifications",
}
const UNSET: Record<string, string> = { agent: "Default", model: "Default" }

function notifyText(n: Notify) {
  if (!n.enabled) return "Off"
  const on = [n.onStart && "on start", n.onFinish && "on finish", n.onFinish && n.showResult && "with result"].filter(Boolean)
  return on.length ? `On: ${on.join(", ")}` : "On"
}

function RunRow(props: { env: Env; run: Run }) {
  const { ui } = props.env.ctx
  const r = () => props.run
  const t = () => r().tokens
  return (
    <li class="sched-entry sched-entry-run">
      <div class="sched-run-top">
        <span class="sched-entry-time">{fmt(r().startedAt)}</span>
        <span class={`sched-badge ${statusClass(r().status)}`}>{statusLabel[r().status] ?? r().status}</span>
        <span class="sched-muted">{r().trigger === "manual" ? "Manual run" : "Scheduled run"}</span>
        <span class="sched-spacer" />
        <Show when={r().sessionID}>
          <ui.Button size="small" variant="ghost" icon="square-arrow-top-right" onClick={() => openSession(props.env, r().sessionID)}>
            Open session
          </ui.Button>
        </Show>
      </div>
      <div class="sched-run-grid">
        <span class="sched-k">Finished</span>
        <span>{r().finishedAt ? fmt(r().finishedAt!) : "—"}</span>
        <span class="sched-k">Duration</span>
        <span>{duration(r().durationMs ?? (r().finishedAt ? r().finishedAt! - r().startedAt : undefined))}</span>
        <Show when={r().model}>
          <span class="sched-k">Model</span>
          <span>{r().model}</span>
        </Show>
        <Show when={t()}>
          {(tk) => (
            <>
              <span class="sched-k">Tokens</span>
              <span>
                {n(tk().input)} in · {n(tk().output)} out · {n(tk().reasoning)} reasoning · {n(tk().cacheRead)}/{n(tk().cacheWrite)} cache r/w
              </span>
            </>
          )}
        </Show>
        <Show when={r().cost !== undefined}>
          <span class="sched-k">Cost</span>
          <span>${r().cost!.toFixed(4)}</span>
        </Show>
      </div>
      <Show when={r().error}>
        <div class="sched-error sched-run-error">{r().error}</div>
      </Show>
    </li>
  )
}

function Params(props: { job: JobSnapshot }) {
  const j = () => props.job
  return (
    <div class="sched-run-grid">
      <span class="sched-k">Name</span>
      <span>{j().name}</span>
      <span class="sched-k">Status</span>
      <span>{j().enabled ? "Active" : "Paused"}</span>
      <span class="sched-k">Schedule</span>
      <span>{j().description}</span>
      <span class="sched-k">Directory</span>
      <span class="sched-wrap">{j().directory}</span>
      <span class="sched-k">Agent</span>
      <span>{j().agent ?? "Default"}</span>
      <span class="sched-k">Model</span>
      <span>{j().model ?? "Default"}</span>
      <span class="sched-k">Notifications</span>
      <span>{notifyText(j().notify)}</span>
      <span class="sched-k">Prompt</span>
      <span class="sched-text">{j().prompt}</span>
    </div>
  )
}

function Change(props: { change: JobChange }) {
  const c = () => props.change
  const side = (v?: string) => v ?? UNSET[c().field] ?? "None"
  const long = () => c().field === "prompt"
  return (
    <>
      <span class="sched-k">{FIELD[c().field] ?? c().field}</span>
      <Show
        when={long()}
        fallback={
          <span class="sched-wrap">
            <span class="sched-was">{side(c().from)}</span> → {side(c().to)}
          </span>
        }
      >
        <div class="sched-change-long">
          <div class="sched-text sched-was">{side(c().from)}</div>
          <div class="sched-text">{side(c().to)}</div>
        </div>
      </Show>
    </>
  )
}

function EventRow(props: { event: JobEvent }) {
  const e = () => props.event
  return (
    <li class={`sched-entry sched-entry-${e().kind}`}>
      <div class="sched-run-top">
        <span class="sched-entry-time">{fmt(e().at)}</span>
        <span class="sched-badge sched-ev">{e().kind === "created" ? "Created" : "Edited"}</span>
      </div>
      <Switch>
        <Match when={e().kind === "created" && e().job}>{(job) => <Params job={job()} />}</Match>
        <Match when={e().kind === "created"}>
          <div class="sched-muted sched-note">This job was created before its settings were logged, so its initial parameters aren't available.</div>
        </Match>
        <Match when={e().changes?.length}>
          <div class="sched-run-grid">
            <For each={e().changes}>{(c) => <Change change={c} />}</For>
          </div>
        </Match>
      </Switch>
    </li>
  )
}

export function openLogsDialog(env: Env, job: Job) {
  const { ctx } = env
  const ui = ctx.ui
  return ctx.dialogs.open((dialog) => {
    const [logs, { refetch }] = createResource(() => env.rpc.logs(job.id, 100))
    const abort = new AbortController()
    onCleanup(() => abort.abort())
    try {
      for (const name of ["changed", "runStarted", "runFinished"]) env.rpc.events.on(name, () => void refetch(), { signal: abort.signal })
    } catch {}

    // Oldest first: creation, then runs and edits as they happened. A run's place is when it started.
    const entries = (): Entry[] => {
      const l = logs.latest
      if (!l) return []
      const out: Entry[] = [
        ...l.runs.map((run) => ({ type: "run" as const, run, at: run.startedAt, key: `r-${run.id}` })),
        ...(l.events ?? []).map((event) => ({ type: "event" as const, event, at: event.at, key: `e-${event.id}` })),
      ]
      // At the same instant, creation comes first, then edits, then runs.
      const rank = (x: Entry) => (x.type === "event" ? (x.event.kind === "created" ? 0 : 1) : 2)
      return out.sort((a, b) => a.at - b.at || rank(a) - rank(b))
    }

    // On open, show the newest entry (the bottom); later refreshes leave the scroll position alone.
    let list: HTMLUListElement | undefined
    let scrolled = false
    createEffect(() => {
      if (scrolled || !entries().length) return
      scrolled = true
      requestAnimationFrame(() => (list?.lastElementChild as HTMLElement | null)?.scrollIntoView({ block: "end" }))
    })

    return (
      <ui.Dialog
        title={`Logs: ${job.name}`}
        description="When the job was created, each change to it, and each run: when it started, how it ended and what it used. Model output isn't stored here; open the session to read it."
        size="large"
        footer={
          <ui.Button variant="contrast" onClick={() => dialog.close()}>
            Close
          </ui.Button>
        }
      >
        <div class="sched-logs">
          <Show when={logs.loading && !logs.latest}>
            <div class="sched-center">
              <ui.Loader />
            </div>
          </Show>
          <Show when={logs.error}>
            <div class="sched-error">Couldn't load the logs: {message(logs.error)}</div>
          </Show>
          <Show when={logs.latest}>
            <Show when={entries().length} fallback={<div class="sched-empty">Nothing logged yet.</div>}>
              <ul class="sched-timeline" ref={list}>
                <For each={entries()}>
                  {(x) => (x.type === "run" ? <RunRow env={env} run={x.run} /> : <EventRow event={x.event} />)}
                </For>
              </ul>
            </Show>
          </Show>
        </div>
      </ui.Dialog>
    )
  })
}
