/**
 * Remote sheet (specs/ui-in-context-settings.md, P5-2): the existing Remote control and Messaging channels
 * Settings sections shown as two tabs in one dialog. Same components, data and actions; Settings pages stay.
 */
import { memo, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { MessagingChannelsSection } from "@/settings/MessagingChannelsSection.js";
import { RemoteControlSection } from "@/settings/RemoteControlSection.js";
import { normalizeRemoteSheetTab, remoteSheetTabs } from "@/v4/remote/remoteSheetModel.js";

export const RemoteSheet = memo(function RemoteSheet({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [tab, setTab] = useState(normalizeRemoteSheetTab(undefined));
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto" data-testid="remote-sheet">
        <DialogHeader>
          <DialogTitle>Remote &amp; channels</DialogTitle>
          <DialogDescription>Remote control and messaging channels, the same settings as in Settings.</DialogDescription>
        </DialogHeader>
        <Tabs value={tab} onValueChange={(value) => setTab(normalizeRemoteSheetTab(value))}>
          <TabsList>
            {remoteSheetTabs().map((entry) => (
              <TabsTrigger key={entry.id} value={entry.id} data-testid={`remote-sheet-tab-${entry.id}`}>
                {entry.label}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="remote">{open ? <RemoteControlSection /> : null}</TabsContent>
          <TabsContent value="channels">{open ? <MessagingChannelsSection /> : null}</TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
});
