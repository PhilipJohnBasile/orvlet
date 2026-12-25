import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

const swift = `import OrvletInferenceFFI

// Use an installed model ID.
let model = "mlx-community/Qwen3-0.6B-4bit"
let engine = try OrvletInferenceRuntime()
do {
    try await engine.load(model: model)
    let reply = try await engine.complete(
        model: model,
        messages: [.init(role: .user, content: "Hello")],
        maxTokens: 64
    )
    print(reply.text)
    await engine.shutdown()
} catch {
    await engine.shutdown()
    throw error
}`;

const c = String.raw`#include "orvlet_inference_ffi.h"
#include <dispatch/dispatch.h>
#include <stdio.h>

static void done(void *context, orvlet_inference_operation id, char *json) {
    (void)id;
    if (json) puts(json);
    orvlet_inference_free_string(json);
    dispatch_semaphore_signal((dispatch_semaphore_t)context);
}

int main(void) {
    if (orvlet_inference_abi_version() != ORVLET_INFERENCE_ABI_VERSION) return 1;
    char *error = NULL;
    orvlet_inference_handle engine =
        orvlet_inference_create(ORVLET_INFERENCE_ABI_VERSION, "{}", &error);
    if (!engine) {
        if (error) fputs(error, stderr);
        orvlet_inference_free_string(error);
        return 1;
    }

    dispatch_semaphore_t finished = dispatch_semaphore_create(0);
    /* Use an installed model ID in both calls. */
    if (orvlet_inference_load(engine, "mlx-community/Qwen3-0.6B-4bit", done, finished)) {
        dispatch_semaphore_wait(finished, DISPATCH_TIME_FOREVER);
        const char *request = "{\"model\":\"mlx-community/Qwen3-0.6B-4bit\","
            "\"messages\":[{\"role\":\"user\",\"content\":\"Hello\"}],\"maxTokens\":64}";
        if (orvlet_inference_complete(engine, request, done, finished))
            dispatch_semaphore_wait(finished, DISPATCH_TIME_FOREVER);
    }
    if (orvlet_inference_close(engine, done, finished))
        dispatch_semaphore_wait(finished, DISPATCH_TIME_FOREVER);
    dispatch_release(finished);
    return 0;
}`;

export function EngineFfiSnippets({ copy }: { copy: (snippet: string) => Promise<unknown> }) {
  const [language, setLanguage] = useState("swift");
  const [notice, setNotice] = useState("");
  const snippet = language === "swift" ? swift : c;
  return (
    <SettingsGroupCard>
      <div className="space-y-2 py-4">
        <p className="text-ui-base font-medium">In-process inference SDK</p>
        <p className="text-ui-sm text-foreground-subtle">
          Apple silicon only. Use the OrvletInferenceFFI Swift product or link the C example against libOrvletInferenceFFI.
          Keep mlx.metallib beside the library. These examples open a local model without an API key or HTTP listener.
        </p>
        <Tabs value={language} onValueChange={(value) => { setLanguage(value); setNotice(""); }}>
          <TabsList aria-label="Inference SDK language">
            <TabsTrigger value="swift">Swift</TabsTrigger>
            <TabsTrigger value="c">C FFI</TabsTrigger>
          </TabsList>
        </Tabs>
        <pre className="max-h-80 overflow-auto rounded-lg bg-surface p-3 text-ui-sm"><code>{snippet}</code></pre>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" onClick={async () => {
            try { await copy(snippet); setNotice("SDK example copied."); }
            catch { setNotice("Could not copy the SDK example."); }
          }}>Copy SDK example</Button>
          {notice ? <span role="status" className="text-ui-sm text-foreground-subtle">{notice}</span> : null}
        </div>
      </div>
    </SettingsGroupCard>
  );
}
