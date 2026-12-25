// Settings → Privacy & network → Restricted profile (specs/restricted-profile.md): the Host reads and
// changes this Mac's profile file for the renderer. Every agent, the Host and Main read the same
// file for their own decisions; this access only edits it.
import {
  loadAdministratorRequirements,
} from "@orvlet/shared/managed-requirements-node";
import { restrictedProfileChangeRequestSchema, type RestrictedProfileView } from "@orvlet/shared/restricted-profile-change";
import {
  changeRestrictedProfile,
  restrictedProfileHome,
  restrictedProfileView,
} from "@orvlet/shared/restricted-profile-node";

export function createRestrictedProfileAccess(options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  async function context() {
    const administrator = await loadAdministratorRequirements({ env, platform });
    return { home: restrictedProfileHome(env), managed: administrator.requirements?.restrictedProfile ?? null };
  }
  return {
    async get(): Promise<RestrictedProfileView> {
      return restrictedProfileView(await context());
    },
    async change(request: unknown): Promise<RestrictedProfileView> {
      const parsed = restrictedProfileChangeRequestSchema.parse(request);
      const options = await context();
      const result = await changeRestrictedProfile(parsed, options);
      if (!result.ok) throw new Error(result.error);
      return restrictedProfileView(options);
    },
  };
}
