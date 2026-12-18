import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { toast } from "sonner";
import { Sparkles, Trash2, Search } from "lucide-react";
import {
  ensureDir,
  moveFile,
  listEmptyFolders,
  removeEmptyFolder,
  thumbnailDataUrl,
  type EmptyFolder,
  type ScannedFile,
} from "@/lib/fs";
import { beginJournalRun, journaledMove, finishJournalRun } from "@/lib/safe-operations";
import {
  targetFolder,
  customTargetFolder,
  safeRelativeFolder,
  extOf,
  isUnsafeFile,
  groupFolderPlan,
  recommendStructure,
  categoryOf,
  type Strategy,
} from "@/lib/organize";
import {
  folderSuggestionBatchSize,
  getOllamaConfig,
  ollamaModelSupportsVision,
  suggestFoldersWithOllama,
} from "@/lib/ollama";
import { useProviderSettings } from "./ProviderSettings";
import { Badge } from "@/components/ui/badge";
import { logActivity } from "@/lib/activity";

interface Rule {
  ext: string;
  folder: string;
}
const PROFILE_KEY = "drivetidy.restructure-profile.v1";
const PROFILES_KEY = "drivetidy.restructure-profiles.v1";
const ACTIVE_PROFILE_KEY = "drivetidy.restructure-active-profile.v1";
type Layout = { base: string; strategy: Strategy; template: string; rules: Rule[] };
function loadProfile(): { base: string; strategy: Strategy; template: string; rules: Rule[] } {
  const fallback = {
    base: "Organized",
    strategy: "category-date" as Strategy,
    template: "{category}/{year}/{month}/{extension}",
    rules: [] as Rule[],
  };
  try {
    const value = JSON.parse(localStorage.getItem(PROFILE_KEY) ?? "null");
    if (!value || typeof value !== "object") return fallback;
    return {
      base: typeof value.base === "string" ? value.base : fallback.base,
      strategy: ["category", "type", "date", "category-date", "custom"].includes(value.strategy)
        ? value.strategy
        : fallback.strategy,
      template: typeof value.template === "string" ? value.template : fallback.template,
      rules: Array.isArray(value.rules)
        ? value.rules
            .filter(
              (r: unknown): r is Rule =>
                !!r &&
                typeof (r as Rule).ext === "string" &&
                typeof (r as Rule).folder === "string",
            )
            .slice(0, 100)
        : [],
    };
  } catch {
    return fallback;
  }
}

export function RestructurePanel({
  root,
  files,
  onChanged,
}: {
  root: FileSystemDirectoryHandle;
  files: ScannedFile[];
  onChanged: () => void;
}) {
  const [profile] = useState(loadProfile);
  const [profiles, setProfiles] = useState<Record<string, Layout>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(PROFILES_KEY) ?? "null");
      if (saved && typeof saved === "object" && Object.keys(saved).length) return saved;
    } catch {
      /* migrate legacy layout below */
    }
    return { Default: loadProfile() };
  });
  const [profileName, setProfileName] = useState(() => {
    try {
      return localStorage.getItem(ACTIVE_PROFILE_KEY) || "Default";
    } catch {
      return "Default";
    }
  });
  const [newProfileName, setNewProfileName] = useState("");
  const [strategy, setStrategy] = useState<Strategy>(profile.strategy);
  const [base, setBase] = useState(profile.base);
  const [template, setTemplate] = useState(profile.template);
  const [rules, setRules] = useState<Rule[]>(profile.rules);
  const [newRule, setNewRule] = useState<Rule>({ ext: "", folder: "" });
  const [progress, setProgress] = useState<number | null>(null);
  const [cleanEmptied, setCleanEmptied] = useState(true);
  const [cleanExisting, setCleanExisting] = useState(false);
  const [emptyPreview, setEmptyPreview] = useState<EmptyFolder[] | null>(null);
  const [removing, setRemoving] = useState(false);
  const stopRef = useRef<AbortController | null>(null);
  const [report, setReport] = useState<{
    moved: { from: string; to: string }[];
    fail: number;
    remaining: number;
  } | null>(null);
  const aiSettings = useProviderSettings();
  const [aiFolders, setAiFolders] = useState<Record<string, string>>({});
  const [aiProgress, setAiProgress] = useState<[number, number] | null>(null);
  const [aiStopper, setAiStopper] = useState<AbortController | null>(null);
  const [fileOverrides, setFileOverrides] = useState<
    Record<string, { keep?: boolean; folder?: string }>
  >({});
  const [previewQuery, setPreviewQuery] = useState("");
  const [previewPage, setPreviewPage] = useState(0);
  const [visionMode, setVisionMode] = useState(false);

  const suggestLayout = async () => {
    const candidates = files.filter(
      (file) =>
        !isUnsafeFile(file.name) && !(basePath.path && file.path.startsWith(basePath.path + "/")),
    );
    if (!candidates.length) return;
    const controller = new AbortController();
    setAiStopper(controller);
    setAiProgress([0, candidates.length]);
    setAiFolders({});
    let accepted = 0;
    try {
      const config = getOllamaConfig();
      const model = visionMode ? config.visionModel : config.model;
      const batchSize = visionMode
        ? Math.min(5, folderSuggestionBatchSize(model))
        : folderSuggestionBatchSize(model);
      if (visionMode && !(await ollamaModelSupportsVision(controller.signal, model)))
        throw new Error(
          `The selected local model (${model}) does not report vision support. Choose a vision model such as llava-phi3 or moondream, then retry.`,
        );
      for (let start = 0; start < candidates.length; start += batchSize) {
        controller.signal.throwIfAborted();
        const batch = candidates.slice(start, start + batchSize);
        const images: string[] = [];
        const inputs = await Promise.all(
          batch.map(async (file) => {
            const modified = new Date(file.lastModified);
            const input: import("@/lib/ollama").FolderSuggestionInput = {
              name: file.name,
              extension: extOf(file.name) || "no extension",
              category: categoryOf(file.name),
              currentFolder: file.path.split("/").slice(0, -1).join("/") || "root",
              modified: Number.isNaN(modified.getTime())
                ? "unknown"
                : modified.toISOString().slice(0, 10),
              size: file.size,
            };
            if (
              visionMode &&
              (/^(image|video)\//.test(file.type) ||
                /\.(?:png|jpe?g|gif|webp|bmp|mp4|mov|webm|m4v|mkv)$/i.test(file.name))
            ) {
              try {
                const encoded = (await thumbnailDataUrl(file, 384)).split(",")[1];
                if (encoded) {
                  input.imageIndex = images.length;
                  images.push(encoded);
                }
              } catch {
                /* metadata only if a preview cannot be decoded */
              }
            }
            return input;
          }),
        );
        const suggestions = await suggestFoldersWithOllama(
          inputs,
          controller.signal,
          images,
          model,
        );
        const next: Record<string, string> = {};
        for (const suggestion of suggestions) {
          const file = batch[suggestion.index];
          if (!file) continue;
          try {
            const safe = safeRelativeFolder(suggestion.folder);
            if (safe) next[file.id] = safe;
          } catch {
            /* Unsafe model output is excluded from the move plan. */
          }
        }
        accepted += Object.keys(next).length;
        setAiFolders((current) => ({ ...current, ...next }));
        setAiProgress([Math.min(start + batch.length, candidates.length), candidates.length]);
      }
      aiSettings.updateStatus({
        state: "ready",
        message: "Connected · local AI folder suggestions ready",
      });
      if (accepted < candidates.length)
        toast(
          `Local AI suggested folders for ${accepted} of ${candidates.length} files. Review the plan; remaining files use the selected rule.`,
        );
      else
        toast.success(
          `Local AI suggested folders for ${accepted} files. Review the plan before applying.`,
        );
    } catch (error) {
      if ((error as Error).name === "AbortError")
        toast("Folder suggestions stopped. No files were moved.");
      else {
        const message = error instanceof Error ? error.message : String(error);
        aiSettings.updateStatus({
          state: message.toLowerCase().includes("model missing") ? "missing" : "error",
          message,
        });
        toast.error(message);
      }
    } finally {
      setAiProgress(null);
      setAiStopper(null);
    }
  };

  useEffect(() => {
    try {
      localStorage.setItem(PROFILE_KEY, JSON.stringify({ base, strategy, template, rules }));
    } catch {
      /* preferences are optional */
    }
  }, [base, strategy, template, rules]);
  useEffect(() => {
    try {
      localStorage.setItem(ACTIVE_PROFILE_KEY, profileName);
    } catch {
      /* optional preference */
    }
  }, [profileName]);
  useEffect(() => {
    setProfiles((current) => {
      const next = { ...current, [profileName]: { base, strategy, template, rules } };
      try {
        localStorage.setItem(PROFILES_KEY, JSON.stringify(next));
      } catch {
        /* optional preference */
      }
      return next;
    });
  }, [base, strategy, template, rules, profileName]);

  const basePath = useMemo(() => {
    try {
      return { path: safeRelativeFolder(base), error: "" };
    } catch (e) {
      return { path: "", error: e instanceof Error ? e.message : String(e) };
    }
  }, [base]);
  const planResult = useMemo(() => {
    if (basePath.error)
      return {
        items: [] as { f: ScannedFile; folder: string; keep: boolean }[],
        error: basePath.error,
      };
    try {
      const items = files
        .filter((f) => !isUnsafeFile(f.name))
        .filter((f) => !basePath.path || !f.path.startsWith(basePath.path + "/"))
        .map((f) => {
          const rule = rules.find((r) => r.ext.replace(/^\./, "").toLowerCase() === extOf(f.name));
          const suggested = aiFolders[f.id];
          const custom = fileOverrides[f.id]?.folder;
          const relative = custom
            ? safeRelativeFolder(custom)
            : rule
              ? safeRelativeFolder(rule.folder)
              : suggested
                ? safeRelativeFolder(suggested)
                : strategy === "custom"
                  ? customTargetFolder(f, template)
                  : targetFolder(f, strategy);
          const folder = safeRelativeFolder([basePath.path, relative].filter(Boolean).join("/"));
          return { f, folder, keep: !!fileOverrides[f.id]?.keep };
        })
        .filter((p) => p.keep || p.f.path.split("/").slice(0, -1).join("/") !== p.folder);
      return { items, error: "" };
    } catch (e) {
      return {
        items: [] as { f: ScannedFile; folder: string; keep: boolean }[],
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }, [files, strategy, basePath, rules, template, aiFolders, fileOverrides]);
  const decisions = planResult.items;
  const plan = decisions.filter((item) => !item.keep);
  const recommendation = useMemo(() => recommendStructure(files), [files]);
  const visiblePlan = useMemo(() => {
    const query = previewQuery.trim().toLowerCase();
    return decisions.filter(
      ({ f, folder, keep }) =>
        !query || `${f.path} ${keep ? "kept here" : folder}`.toLowerCase().includes(query),
    );
  }, [decisions, previewQuery]);
  const pagePlan = useMemo(
    () => visiblePlan.slice(previewPage * 200, (previewPage + 1) * 200),
    [visiblePlan, previewPage],
  );
  const switchProfile = (name: string) => {
    const selected = profiles[name];
    if (!selected) return;
    setProfileName(name);
    setBase(selected.base);
    setStrategy(selected.strategy);
    setTemplate(selected.template);
    setRules(selected.rules);
    setAiFolders({});
    setFileOverrides({});
  };
  const saveAsProfile = () => {
    const name = newProfileName.trim().slice(0, 40);
    if (!name) return;
    setProfiles((current) => ({ ...current, [name]: { base, strategy, template, rules } }));
    setProfileName(name);
    setNewProfileName("");
  };
  const renameProfile = () => {
    const name = newProfileName.trim().slice(0, 40);
    if (!name || name === profileName) return;
    setProfiles((current) => {
      const next = { ...current, [name]: { base, strategy, template, rules } };
      delete next[profileName];
      return next;
    });
    setProfileName(name);
    setNewProfileName("");
  };
  const exportProfiles = () => {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(profiles, null, 2)], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "drivetidy-layouts.json";
    link.click();
    URL.revokeObjectURL(url);
  };
  const importProfiles = async (file?: File) => {
    if (!file || file.size > 256_000) {
      if (file) toast.error("Layout file is too large (maximum 256 KB).");
      return;
    }
    try {
      const parsed = JSON.parse(await file.text()) as Record<string, Partial<Layout>>;
      const next: Record<string, Layout> = Object.create(null) as Record<string, Layout>;
      for (const [name, value] of Object.entries(parsed)) {
        if (
          !name.trim() ||
          ["__proto__", "constructor", "prototype"].includes(name.toLowerCase()) ||
          !value ||
          typeof value.base !== "string" ||
          typeof value.template !== "string" ||
          typeof value.strategy !== "string" ||
          !["category", "type", "date", "category-date", "custom"].includes(value.strategy) ||
          !Array.isArray(value.rules)
        )
          continue;
        const rules = value.rules
          .filter(
            (r): r is Rule => !!r && typeof r.ext === "string" && typeof r.folder === "string",
          )
          .slice(0, 100);
        next[name.slice(0, 40)] = {
          base: value.base.slice(0, 160),
          strategy: value.strategy as Strategy,
          template: value.template.slice(0, 300),
          rules,
        };
      }
      const firstName = Object.keys(next)[0];
      if (!firstName) throw new Error("No valid layouts were found in that file.");
      const first = next[firstName];
      if (!first) return;
      setProfiles(next);
      setProfileName(firstName);
      setBase(first.base);
      setStrategy(first.strategy);
      setTemplate(first.template);
      setRules(first.rules);
      setAiFolders({});
      setFileOverrides({});
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not import layouts.");
    }
  };
  const addRule = () => {
    const ext = newRule.ext.trim().replace(/^\./, "").toLowerCase();
    try {
      if (!/^[a-z0-9][a-z0-9_-]{0,19}$/.test(ext))
        throw new Error("Use a file extension with letters/numbers only, such as pdf or 3mf.");
      const folder = safeRelativeFolder(newRule.folder);
      if (!folder) throw new Error("Enter a destination folder.");
      setRules([
        ...rules.filter((r) => r.ext.replace(/^\./, "").toLowerCase() !== ext),
        { ext, folder },
      ]);
      setNewRule({ ext: "", folder: "" });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  const tree = useMemo(() => groupFolderPlan(plan), [plan]);

  const apply = async () => {
    setProgress(0);
    const ac = new AbortController();
    stopRef.current = ac;
    const moved: { from: string; to: string }[] = [];
    let fail = 0,
      stopped = false;
    let journalRun: Awaited<ReturnType<typeof beginJournalRun>> | null = null;
    try {
      journalRun = await beginJournalRun(root, "restructure", "Restructure files");
    } catch (e) {
      setProgress(null);
      toast.error(e instanceof Error ? e.message : String(e));
      return;
    }
    for (const [i, p] of plan.entries()) {
      if (ac.signal.aborted) {
        stopped = true;
        break;
      }
      try {
        const name = await journaledMove(
          journalRun,
          p.f,
          await ensureDir(root, p.folder),
          p.f.name,
          (f, d, n) => moveFile(f, d, n, ac.signal),
          p.folder,
        );
        const to = `${p.folder}/${name}`;
        moved.push({ from: p.f.path, to });
        logActivity("moved", p.f.path, `Moved to ${to}`);
      } catch (e) {
        if (ac.signal.aborted) {
          stopped = true;
          logActivity("stopped", p.f.path, "Stopped mid-move; file left in its original place");
          break;
        }
        fail++;
        logActivity(
          "failed",
          p.f.path,
          `Move failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      setProgress(((i + 1) / plan.length) * 100);
    }
    stopRef.current = null;
    setProgress(null);
    try {
      await finishJournalRun(
        journalRun,
        stopped ? "stopped" : fail ? "completed-with-issues" : "completed",
        fail,
      );
    } catch (e) {
      toast.error(
        `Files were moved, but the final journal update failed: ${String(e)}. Review History before further changes.`,
      );
    }
    const ok = moved.length;
    if (stopped) {
      setReport({ moved, fail, remaining: plan.length - ok - fail });
    } else toast.success(`Moved ${ok} files${fail ? `, ${fail} failed` : ""}`);
    if (cleanEmptied || cleanExisting) {
      try {
        // Deepest-first list of folders now empty; exclude the destination base folder.
        const srcDirs = new Set(
          plan.map((p) => p.f.path.split("/").slice(0, -1).join("/")).filter(Boolean),
        );
        const empties = (await listEmptyFolders(root, basePath.path || undefined)).filter(
          (e) =>
            cleanExisting || [...srcDirs].some((d) => d === e.path || d.startsWith(e.path + "/")),
        );
        if (empties.length) setEmptyPreview(empties);
        else toast.info("No empty folders to remove.");
      } catch {
        /* cleanup scan is best-effort */
      }
    }
    onChanged();
  };

  const removeEmpties = async () => {
    if (!emptyPreview) return;
    setRemoving(true);
    let ok = 0,
      fail = 0;
    for (const e of emptyPreview) {
      try {
        await removeEmptyFolder(e);
        ok++;
      } catch {
        fail++;
      } // non-empty or locked folders are skipped, never force-deleted
    }
    setRemoving(false);
    setEmptyPreview(null);
    toast.success(`Removed ${ok} empty folders${fail ? `, ${fail} skipped (not empty)` : ""}`);
    onChanged();
  };

  return (
    <div className="space-y-4">
      <section className="flex flex-wrap items-end gap-2 rounded-lg border border-border bg-card p-3">
        <div className="min-w-40 flex-1 space-y-1">
          <label className="text-xs font-medium text-muted-foreground">Saved layout</label>
          <Select value={profileName} onValueChange={switchProfile}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.keys(profiles)
                .sort()
                .map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
        </div>
        <Input
          aria-label="New layout name"
          value={newProfileName}
          onChange={(e) => setNewProfileName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") saveAsProfile();
          }}
          placeholder="Layout name"
          className="max-w-48"
        />
        <Button variant="secondary" onClick={saveAsProfile} disabled={!newProfileName.trim()}>
          Save as
        </Button>
        <Button
          variant="outline"
          onClick={renameProfile}
          disabled={!newProfileName.trim() || newProfileName.trim() === profileName}
        >
          Rename
        </Button>
        <Button
          variant="outline"
          onClick={() => {
            let name = `${profileName} copy`;
            let suffix = 2;
            while (profiles[name]) name = `${profileName} copy ${suffix++}`;
            const copy = { base, strategy, template, rules };
            setProfiles((current) => ({ ...current, [name]: copy }));
            setProfileName(name);
          }}
        >
          Duplicate
        </Button>
        {Object.keys(profiles).length > 1 && (
          <Button
            variant="ghost"
            onClick={() => {
              const remaining = Object.keys(profiles).filter((name) => name !== profileName);
              if (!remaining.length) return;
              setProfiles((current) => {
                const next = { ...current };
                delete next[profileName];
                return next;
              });
              switchProfile(remaining[0]!);
            }}
          >
            Delete
          </Button>
        )}
        <Button variant="outline" onClick={exportProfiles}>
          Export
        </Button>
        <label className="inline-flex cursor-pointer items-center rounded-md border border-border px-3 py-2 text-sm hover:bg-accent">
          Import
          <input
            type="file"
            accept="application/json,.json"
            className="sr-only"
            onChange={(e) => {
              void importProfiles(e.target.files?.[0]);
              e.currentTarget.value = "";
            }}
          />
        </label>
      </section>
      <div className="grid gap-4 rounded-lg border border-border bg-card p-4 md:grid-cols-3">
        <div className="space-y-1">
          <label className="font-mono text-xs uppercase tracking-wider text-muted-foreground">
            Organize by
          </label>
          <Select value={strategy} onValueChange={(v) => setStrategy(v as Strategy)}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="category">Category (Images, Videos…)</SelectItem>
              <SelectItem value="type">File type (JPG, PDF…)</SelectItem>
              <SelectItem value="date">Date (Year / Month)</SelectItem>
              <SelectItem value="category-date">Category → Year → Month</SelectItem>
              <SelectItem value="custom">Custom folder template</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {strategy === "custom" && (
          <div className="space-y-1 md:col-span-3">
            <label className="font-mono text-xs uppercase tracking-wider text-muted-foreground">
              Folder template
            </label>
            <Input
              value={template}
              onChange={(e) => setTemplate(e.target.value)}
              className="font-mono"
              placeholder="{category}/{year}/{month}/{extension}"
            />
            <p className="text-xs text-muted-foreground">
              Tokens: <code>{"{category}"}</code>, <code>{"{extension}"}</code>,{" "}
              <code>{"{year}"}</code>, <code>{"{month}"}</code>, <code>{"{currentFolder}"}</code>.
              Separate folders with /.
            </p>
          </div>
        )}
        <div className="space-y-1">
          <label className="font-mono text-xs uppercase tracking-wider text-muted-foreground">
            Into folder
          </label>
          <Input
            value={base}
            onChange={(e) => setBase(e.target.value)}
            className="font-mono"
            placeholder="(drive root)"
          />
        </div>
        <div className="space-y-1">
          <label className="font-mono text-xs uppercase tracking-wider text-muted-foreground">
            Custom rule
          </label>
          <div className="flex gap-2">
            <Input
              value={newRule.ext}
              onChange={(e) => setNewRule({ ...newRule, ext: e.target.value })}
              placeholder="ext"
              className="w-20 font-mono"
            />
            <Input
              value={newRule.folder}
              onChange={(e) => setNewRule({ ...newRule, folder: e.target.value })}
              placeholder="Folder/Sub"
              className="font-mono"
            />
            <Button
              variant="secondary"
              disabled={!newRule.ext || !newRule.folder}
              onClick={addRule}
            >
              Add
            </Button>
          </div>
          <div className="flex flex-wrap gap-1 pt-1">
            {rules.map((r, i) => (
              <button
                key={i}
                onClick={() => setRules(rules.filter((_, j) => j !== i))}
                className="rounded bg-secondary px-2 py-0.5 font-mono text-xs text-secondary-foreground hover:bg-destructive/20"
                title="Remove rule"
              >
                .{r.ext.replace(".", "")} → {r.folder} ×
              </button>
            ))}
          </div>
        </div>
      </div>

      <section className="space-y-3 rounded-lg border border-primary/25 bg-primary/[0.04] p-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="mr-auto">
            <div className="flex items-center gap-2 font-semibold">
              <Sparkles className="h-4 w-4 text-primary" />
              Local AI folder suggestions
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Uses Ollama on this PC with filenames and basic metadata. Optional vision sends only
              small image/video previews to your local model. Review the plan below; nothing moves
              until you apply it.
            </p>
          </div>
          <Badge
            variant={aiSettings.statuses["ollama"]?.state === "ready" ? "default" : "secondary"}
          >
            {aiSettings.checking["ollama"]
              ? "Checking local AI…"
              : (aiSettings.statuses["ollama"]?.message ?? "Checking local AI…")}
          </Badge>
          <label className="flex items-center gap-2 text-xs">
            <Checkbox
              checked={visionMode}
              onCheckedChange={(value) => setVisionMode(value === true)}
            />
            Use small media previews (slower)
          </label>
          <Button
            variant="secondary"
            onClick={() => void suggestLayout()}
            disabled={
              !!aiProgress ||
              aiSettings.checking["ollama"] ||
              !aiSettings.statuses["ollama"] ||
              ["missing", "invalid", "denied"].includes(aiSettings.statuses["ollama"].state) ||
              !files.length
            }
          >
            <Sparkles className="h-4 w-4" />
            {Object.keys(aiFolders).length ? "Refresh AI suggestions" : "Suggest folder layout"}
          </Button>
          {Object.keys(aiFolders).length > 0 && (
            <Button variant="ghost" onClick={() => setAiFolders({})} disabled={!!aiProgress}>
              Clear AI suggestions
            </Button>
          )}
          {aiProgress && (
            <Button variant="destructive" onClick={() => aiStopper?.abort()}>
              Stop suggestions
            </Button>
          )}
        </div>
        {aiProgress && (
          <div className="space-y-1">
            <Progress value={(aiProgress[0] / Math.max(1, aiProgress[1])) * 100} />
            <p className="font-mono text-xs text-muted-foreground">
              Suggesting folders for {aiProgress[0]} / {aiProgress[1]} files
            </p>
          </div>
        )}
        {Object.keys(aiFolders).length > 0 && (
          <p className="text-xs text-primary">
            AI suggestions are active for {Object.keys(aiFolders).length} files. Extension rules
            still take priority. Review each destination in the plan before applying.
          </p>
        )}
        {!aiSettings.checking["ollama"] &&
          aiSettings.statuses["ollama"] &&
          aiSettings.statuses["ollama"].state !== "ready" && (
            <Button
              variant="link"
              size="sm"
              className="h-auto p-0"
              onClick={() => void aiSettings.verifyProvider()}
            >
              Check local AI connection
            </Button>
          )}
      </section>
      <p className="text-xs text-muted-foreground">
        Your named layouts and up to 100 extension rules are stored on this device. You can keep any
        file in place or override its destination individually below.
      </p>

      {recommendation && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/30 bg-primary/5 p-3">
          <div>
            <p className="text-sm font-semibold">Suggested layout: {recommendation.title}</p>
            <p className="text-xs text-muted-foreground">{recommendation.detail}</p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setStrategy(recommendation.strategy)}
          >
            Use suggestion
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={cleanEmptied} onCheckedChange={(v) => setCleanEmptied(v === true)} />
          Remove folders emptied by this move
        </label>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={cleanExisting} onCheckedChange={(v) => setCleanExisting(v === true)} />
          Also clean up other empty folders
        </label>
      </div>

      <div className="flex items-center justify-between">
        <div>
          <p className="text-sm text-muted-foreground">
            <span className="font-semibold text-foreground">{plan.length}</span> files will move
            into <span className="font-semibold text-foreground">{tree.length}</span> folders.
          </p>
          {planResult.error && (
            <p role="alert" className="text-xs text-destructive">
              Plan blocked: {planResult.error}
            </p>
          )}
        </div>
        {progress !== null ? (
          <Button variant="destructive" onClick={() => stopRef.current?.abort()}>
            Stop
          </Button>
        ) : (
          <Button onClick={apply} disabled={!plan.length || !!planResult.error}>
            Apply restructure
          </Button>
        )}
      </div>
      {progress !== null && <Progress value={progress} />}

      <section className="space-y-2 rounded-lg border border-border bg-card p-3">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex min-w-56 flex-1 items-center gap-2">
            <Search className="h-4 w-4 text-muted-foreground" />
            <Input
              value={previewQuery}
              onChange={(e) => {
                setPreviewQuery(e.target.value);
                setPreviewPage(0);
              }}
              placeholder="Filter the file preview"
              aria-label="Filter file preview"
            />
          </label>
          <span className="text-xs text-muted-foreground">
            Showing {visiblePlan.length ? previewPage * 200 + 1 : 0}–
            {Math.min((previewPage + 1) * 200, visiblePlan.length)} of {visiblePlan.length} planned
            files
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setPreviewPage((page) => Math.max(0, page - 1))}
            disabled={previewPage === 0}
          >
            Previous
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setPreviewPage((page) => page + 1)}
            disabled={(previewPage + 1) * 200 >= visiblePlan.length}
          >
            Next
          </Button>
        </div>
        <div className="max-h-[32rem] overflow-auto rounded border border-border">
          <table className="w-full min-w-[42rem] text-left text-xs">
            <thead className="sticky top-0 bg-muted">
              <tr>
                <th className="p-2">File</th>
                <th className="p-2">Destination</th>
                <th className="p-2">Decision</th>
              </tr>
            </thead>
            <tbody>
              {pagePlan.map(({ f, folder, keep }) => (
                <tr key={f.id} className="border-t border-border">
                  <td className="max-w-[18rem] truncate p-2 font-mono" title={f.path}>
                    {f.path}
                  </td>
                  <td className="p-2">
                    {keep ? (
                      <span className="text-muted-foreground">Kept in original folder</span>
                    ) : (
                      <Input
                        aria-label={`Destination for ${f.name}`}
                        value={fileOverrides[f.id]?.folder ?? folder}
                        onChange={(e) =>
                          setFileOverrides((current) => ({
                            ...current,
                            [f.id]: { ...current[f.id], folder: e.target.value },
                          }))
                        }
                        className="h-8 font-mono"
                      />
                    )}
                  </td>
                  <td className="whitespace-nowrap p-2">
                    {keep ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          setFileOverrides((current) => {
                            const next = { ...current };
                            delete next[f.id];
                            return next;
                          })
                        }
                      >
                        Use layout
                      </Button>
                    ) : (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          setFileOverrides((current) => ({ ...current, [f.id]: { keep: true } }))
                        }
                      >
                        Keep here
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        setFileOverrides((current) => {
                          const next = { ...current };
                          delete next[f.id];
                          return next;
                        })
                      }
                    >
                      Reset
                    </Button>
                  </td>
                </tr>
              ))}
              {!visiblePlan.length && (
                <tr>
                  <td colSpan={3} className="p-4 text-center text-muted-foreground">
                    No files match this filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <AlertDialog
        open={!!report}
        onOpenChange={(o) => {
          if (!o) setReport(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Stopped — {report?.moved.length ?? 0} files were moved
            </AlertDialogTitle>
            <AlertDialogDescription>
              Nothing else was changed. {report?.remaining ?? 0} files were left where they were
              {report?.fail ? `, and ${report.fail} failed to move` : ""}. Any file that was
              mid-copy stays in its original place.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ul className="max-h-64 space-y-1 overflow-auto rounded-md border border-border p-3">
            {(report?.moved ?? []).slice(0, 500).map((m) => (
              <li key={m.from} className="font-mono text-xs text-muted-foreground">
                {m.from} → <span className="text-foreground">{m.to}</span>
              </li>
            ))}
            {!report?.moved.length && (
              <li className="text-xs text-muted-foreground">No files were moved.</li>
            )}
          </ul>
          <AlertDialogFooter>
            <AlertDialogAction>OK</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={!!emptyPreview}
        onOpenChange={(o) => {
          if (!o && !removing) setEmptyPreview(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {emptyPreview?.length ?? 0} empty folders?</AlertDialogTitle>
            <AlertDialogDescription>
              Only folders that are completely empty are listed. Anything that still contains files
              is skipped — no files are deleted.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ul className="max-h-64 space-y-1 overflow-auto rounded-md border border-border p-3">
            {(emptyPreview ?? []).map((e) => (
              <li
                key={e.path}
                className="flex items-center gap-2 font-mono text-xs text-muted-foreground"
              >
                <Trash2 className="h-3 w-3 shrink-0" />
                {e.path}
              </li>
            ))}
          </ul>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removing}>Keep folders</AlertDialogCancel>
            <AlertDialogAction onClick={removeEmpties} disabled={removing}>
              {removing ? "Removing…" : "Remove empty folders"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
