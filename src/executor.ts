// An executor's registry: the contracts, templates and delegations it runs to renew coins.

/** The body of an executor's `POST /v1/delegation`. */
export interface Delegation {
  templateId: string;
  /** Lower-case hex. */
  variables: Record<string, string>;
}

export class ExecutorError extends Error {}

/**
 * Registers `delegation`, first giving the executor `artifact` and `template` when it lacks the
 * template, which it accepts only with `EXECUTOR_PUBLIC_REGISTRY=true`. Idempotent.
 */
export async function registerRenewal(
  executorUrl: string,
  { artifact, template, delegation }: { artifact: unknown; template: unknown; delegation: Delegation },
): Promise<void> {
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${executorUrl}/v1/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new ExecutorError(`the executor refused the ${path}: ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as { template?: { id: string } };
  };
  const known = await fetch(`${executorUrl}/v1/template/${delegation.templateId}`).then((r) => r.ok);
  if (!known) {
    await post("artifact", { document: JSON.stringify(artifact) });
    const registered = await post("template", { document: JSON.stringify(template) });
    if (registered.template?.id !== delegation.templateId) {
      throw new ExecutorError(`the executor's template id is not ${delegation.templateId}`);
    }
  }
  await post("delegation", delegation);
}

/** The status of the executor's delegation for `address`, or undefined when it has none. */
export async function renewalStatus(executorUrl: string, address: string): Promise<string | undefined> {
  const res = await fetch(`${executorUrl}/v1/delegation?address=${address}`);
  if (res.status === 404) return undefined;
  if (!res.ok) throw new ExecutorError(`the executor answered ${res.status}`);
  const { delegation } = (await res.json()) as { delegation?: { status: string } };
  return delegation?.status;
}
