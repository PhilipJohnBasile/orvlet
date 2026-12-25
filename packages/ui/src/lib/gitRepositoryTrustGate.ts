// Every Git service call the renderer makes passes through this gate (specs/git-hardening.md,
// "Prompt"). When a Host rejects a user Git action with GIT_REPOSITORY_TRUST_REQUIRED, the gate asks
// the user once, saves the decision on that same Host with the reviewed digest, and retries the call
// once. Closing the prompt rejects the call with its original error.
import type { IGitService, IServiceAccessor } from "@orvlet/services";
import { gitRepositoryTrustRequiredData } from "@orvlet/shared";
import { useGitRepositoryTrustStore } from "@/store/gitRepositoryTrustStore.js";

const TRUST_METHODS = new Set(["getRepositoryTrust", "setRepositoryTrust"]);
const gatedServices = new WeakMap<object, IGitService>();
const gatedAccessors = new WeakMap<object, IServiceAccessor>();
/** Objects that already are gates, so wrapping twice returns the same gate. */
const gates = new WeakSet<object>();

function isThenable(value: unknown): value is Promise<unknown> {
  return Boolean(value) && typeof (value as { then?: unknown }).then === "function";
}

async function withTrustRetry(gitService: IGitService, call: () => Promise<unknown>): Promise<unknown> {
  try {
    return await call();
  } catch (error) {
    const data = gitRepositoryTrustRequiredData(error);
    if (!data) throw error;
    const decision = await useGitRepositoryTrustStore.getState().ask({
      data,
      save: async (choice) => {
        await gitService.setRepositoryTrust({ ...data, decision: choice });
      },
    });
    if (!decision) throw error;
    return await call();
  }
}

/** The Git service with the trust prompt in front of it; the same object for the same service. */
export function gateGitService(gitService: IGitService): IGitService {
  if (gates.has(gitService)) return gitService;
  const existing = gatedServices.get(gitService);
  if (existing) return existing;
  const methods = new Map<PropertyKey, unknown>();
  const gated = new Proxy(gitService, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== "function" || property === "then" || TRUST_METHODS.has(String(property))) return value;
      const cached = methods.get(property);
      if (cached) return cached;
      const wrapper = (...args: unknown[]) => {
        const first = (value as (...inner: unknown[]) => unknown).apply(target, args);
        // Events and other non-promise members pass through untouched.
        if (!isThenable(first)) return first;
        let used = false;
        return withTrustRetry(target, () => {
          if (!used) {
            used = true;
            return first;
          }
          return (value as (...inner: unknown[]) => Promise<unknown>).apply(target, args);
        });
      };
      methods.set(property, wrapper);
      return wrapper;
    },
  });
  gatedServices.set(gitService, gated);
  gates.add(gated);
  return gated;
}

/** The accessor with its Git service gated; the same object for the same accessor. */
export function withGitRepositoryTrustGate<T extends IServiceAccessor | null>(services: T): T {
  if (!services || gates.has(services)) return services;
  const existing = gatedAccessors.get(services);
  if (existing) return existing as T;
  const gated = new Proxy(services, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      return property === "gitService" && value ? gateGitService(value as IGitService) : value;
    },
  });
  gatedAccessors.set(services, gated);
  gates.add(gated);
  return gated as T;
}
