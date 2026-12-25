"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useEffect } from "react";

import { signInHref } from "@/lib/oauth.ts";
import { useMyTenants } from "@/lib/queries.ts";
import { useSession } from "@/lib/session.ts";

/** Session and businesses of a connect page; a signed-out visitor signs in and comes back with the same query. */
export function useConnect(path: `/connect/${string}`) {
  const params = useSearchParams();
  const router = useRouter();
  const session = useSession();
  const signedOut = !session.isPending && session.data === null;
  const tenants = useMyTenants(session.data !== null);

  useEffect(() => {
    if (signedOut) router.replace(signInHref(path, window.location.search));
  }, [signedOut, router, path]);

  return { params, router, session, tenants };
}
