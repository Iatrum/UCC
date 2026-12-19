"use client";

import * as React from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/use-toast";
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
import {
  DEFAULT_TIME_CHIT_TEMPLATE,
  DEFAULT_MC_TEMPLATE,
  DEFAULT_REFERRAL_TEMPLATE,
  fillPreviewData,
  hasMcPatientPlaceholder,
} from "@/lib/document-templates";
import { withPrintCss } from "@/lib/document-render";
import { fetchWithTimeout } from "@/lib/fetch-with-timeout";
import { describeFetchError } from "@/lib/load-state";

const MC_VARS = [
  "{{clinicLogo}}", "{{clinicName}}", "{{clinicAddress}}", "{{clinicPhone}}",
  "{{patientName}}", "{{patientNric}}", "{{patientDob}}",
  "{{mcDays}}", "{{mcStartDate}}", "{{mcEndDate}}",
  "{{diagnosisBlock}}", "{{diagnosis}}", "{{doctorName}}", "{{mmcLine}}", "{{date}}",
];

const REFERRAL_VARS = [
  "{{clinicLogo}}", "{{clinicName}}", "{{clinicAddress}}", "{{clinicPhone}}",
  "{{patientName}}", "{{patientNric}}", "{{patientAge}}",
  "{{referralTo}}", "{{referralFrom}}", "{{referralBody}}",
  "{{diagnosis}}", "{{doctorName}}", "{{mmcLine}}", "{{date}}",
];

const TIME_CHIT_VARS = [
  "{{clinicLogo}}", "{{clinicName}}", "{{clinicAddress}}", "{{clinicPhone}}",
  "{{patientName}}", "{{patientNric}}", "{{patientDob}}",
  "{{tcDate}}", "{{tcTimeIn}}", "{{tcTimeOut}}", "{{tcHours}}",
  "{{doctorName}}", "{{mmcLine}}", "{{date}}",
];

interface TemplatePanelProps {
  type: "mc" | "referral" | "time-chit";
  html: string;
  onChange: (html: string) => void;
  onSave: () => void;
  onReset: () => void;
  isSaving: boolean;
}

function TemplatePanel({ type, html, onChange, onSave, onReset, isSaving }: TemplatePanelProps) {
  const vars = type === "time-chit" ? TIME_CHIT_VARS : type === "mc" ? MC_VARS : REFERRAL_VARS;
  const [showVars, setShowVars] = React.useState(false);
  const editorId = React.useId();
  const previewHtml = withPrintCss(fillPreviewData(html));

  return (
    <div className="space-y-3">
      <div className="sticky top-0 z-10 -mx-1 rounded-md border bg-card/95 p-2 shadow-sm backdrop-blur supports-[backdrop-filter]:bg-card/85">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-11 px-3 text-xs text-muted-foreground md:h-8 md:px-2"
            onClick={() => setShowVars((v) => !v)}
          >
            Available placeholders
            {showVars ? (
              <ChevronUp className="ml-1 h-3 w-3" />
            ) : (
              <ChevronDown className="ml-1 h-3 w-3" />
            )}
          </Button>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onReset}>
              Reset to default
            </Button>
            <Button type="button" size="sm" onClick={onSave} disabled={isSaving}>
              {isSaving ? "Saving..." : "Save template"}
            </Button>
          </div>
        </div>
        <p className="mt-1.5 px-1 text-xs text-muted-foreground">
          Keep every {"{{placeholder}}"} exactly as written (including the double braces), or the printed document will show blanks or raw text.
        </p>
        {type === "mc" && !hasMcPatientPlaceholder(html) && (
          <p role="status" className="mt-1.5 px-1 text-sm font-medium">
            This template will print without patient details. Add {"{{patientName}}"}, {"{{patientNric}}"}, or {"{{patientDob}}"} to include them.
          </p>
        )}
        {showVars && (
          <div className="mt-1.5 flex flex-wrap gap-1.5 rounded-md border bg-muted/40 px-3 py-2">
            {vars.map((v) => (
              <code
                key={v}
                className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-mono text-foreground cursor-pointer hover:bg-accent"
                title="Click to copy"
                onClick={() => navigator.clipboard.writeText(v).catch(() => null)}
              >
                {v}
              </code>
            ))}
          </div>
        )}
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <div className="min-w-0 space-y-2">
          <label htmlFor={editorId} className="text-sm font-medium">Template HTML</label>
          <Textarea
            id={editorId}
            value={html}
            onChange={(e) => onChange(e.target.value)}
            className="h-[600px] resize-y overflow-auto font-mono text-xs leading-relaxed"
            spellCheck={false}
          />
        </div>
        <div className="min-w-0 space-y-2">
          <p className="text-sm font-medium">Live preview — fictional sample data</p>
          <iframe
            srcDoc={previewHtml}
            sandbox=""
            className="h-[600px] w-full rounded-md border bg-white"
            title={type === "time-chit" ? "Time Chit template preview" : type === "mc" ? "Medical certificate template preview" : "Referral letter template preview"}
          />
        </div>
      </div>
    </div>
  );
}

export function DocumentTemplateEditor() {
  const { toast } = useToast();
  const [isLoading, setIsLoading] = React.useState(true);
  const [isSaving, setIsSaving] = React.useState(false);
  const [tcHtml, setTcHtml] = React.useState(DEFAULT_TIME_CHIT_TEMPLATE);
  const [mcHtml, setMcHtml] = React.useState(DEFAULT_MC_TEMPLATE);
  const [referralHtml, setReferralHtml] = React.useState(DEFAULT_REFERRAL_TEMPLATE);
  const [saveTarget, setSaveTarget] = React.useState<"mc" | "referral" | "time-chit" | null>(null);
  const [resetTarget, setResetTarget] = React.useState<"mc" | "referral" | "time-chit" | null>(null);
  // Task 686: if the saved templates cannot be loaded the editor must NOT fall back to the defaults, because a Save
  // would then overwrite the clinic's custom template. Show an error + Retry instead.
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [reloadKey, setReloadKey] = React.useState(0);

  React.useEffect(() => {
    let active = true;
    (async () => {
      try {
        const get = (type: string) => fetchWithTimeout(`/api/document-templates?type=${type}`, {}, 15_000);
        const [mcRes, refRes, tcRes] = await Promise.all([get("mc"), get("referral"), get("time-chit")]);
        if (!active) return;
        if (!mcRes.ok || !refRes.ok || !tcRes.ok) throw new Error("Could not load the saved templates.");
        if (tcRes.ok) { const data = await tcRes.json(); if (data.html) setTcHtml(data.html); }
        if (mcRes.ok) {
          const data = await mcRes.json();
          if (data.html) setMcHtml(data.html);
        }
        if (refRes.ok) {
          const data = await refRes.json();
          if (data.html) setReferralHtml(data.html);
        }
      } catch (err) {
        if (active) setLoadError(describeFetchError(err, "Could not load the saved templates."));
      } finally {
        if (active) setIsLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [reloadKey]);

  const handleSave = async (type: "mc" | "referral" | "time-chit") => {
    setIsSaving(true);
    try {
      const html = type === "time-chit" ? tcHtml : type === "mc" ? mcHtml : referralHtml;
      const res = await fetch("/api/document-templates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type, html }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: "Unknown error" }));
        throw new Error(err.error ?? "Save failed");
      }
      toast({ title: "Template saved", description: "The template has been updated." });
    } catch (e: any) {
      toast({ title: "Save failed", description: e.message, variant: "destructive" });
    } finally {
      setIsSaving(false);
    }
  };

  const confirmReset = () => {
    if (!resetTarget) return;
    if (resetTarget === "time-chit") setTcHtml(DEFAULT_TIME_CHIT_TEMPLATE);
    else if (resetTarget === "mc") setMcHtml(DEFAULT_MC_TEMPLATE);
    else setReferralHtml(DEFAULT_REFERRAL_TEMPLATE);
    setResetTarget(null);
    toast({ title: "Template reset", description: "Default template restored. Save to persist." });
  };

  if (loadError) {
    return (
      <div className="flex items-center gap-3" role="alert">
        <p className="text-sm text-destructive">{loadError}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => { setLoadError(null); setIsLoading(true); setReloadKey((k) => k + 1); }}>Retry</Button>
      </div>
    );
  }

  if (isLoading) {
    return <p className="text-sm text-muted-foreground">Loading templates…</p>;
  }

  return (
    <>
      <Tabs defaultValue="mc">
        <TabsList className="mb-4">
          <TabsTrigger value="time-chit">Time Chit</TabsTrigger>
          <TabsTrigger value="mc">MC Template</TabsTrigger>
          <TabsTrigger value="referral">Referral Letter</TabsTrigger>
        </TabsList>

        <TabsContent value="time-chit">
          <TemplatePanel type="time-chit" html={tcHtml} onChange={setTcHtml}
            onSave={() => setSaveTarget("time-chit")} onReset={() => setResetTarget("time-chit")} isSaving={isSaving} />
        </TabsContent>
        <TabsContent value="mc">
          <TemplatePanel
            type="mc"
            html={mcHtml}
            onChange={setMcHtml}
            onSave={() => setSaveTarget("mc")}
            onReset={() => setResetTarget("mc")}
            isSaving={isSaving}
          />
        </TabsContent>

        <TabsContent value="referral">
          <TemplatePanel
            type="referral"
            html={referralHtml}
            onChange={setReferralHtml}
            onSave={() => setSaveTarget("referral")}
            onReset={() => setResetTarget("referral")}
            isSaving={isSaving}
          />
        </TabsContent>
      </Tabs>

      <AlertDialog open={saveTarget !== null} onOpenChange={(open) => { if (!open) setSaveTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Save template changes?</AlertDialogTitle>
            <AlertDialogDescription>
              {saveTarget === "time-chit" ? "Saving this template changes future Time Chit printouts. Review the preview before saving." : saveTarget === "mc"
                ? "Saving this template changes all future MCs. Review the preview before saving."
                : "Saving this template changes all future referrals. Review the preview before saving."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={isSaving}
              onClick={() => { if (saveTarget) void handleSave(saveTarget); }}
            >
              Save template
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={resetTarget !== null} onOpenChange={(open) => { if (!open) setResetTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reset to default?</AlertDialogTitle>
            <AlertDialogDescription>
              This will replace your current template with the built-in default. You can still
              save or discard after reviewing. This cannot be undone once saved.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={confirmReset}
            >
              Reset
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
