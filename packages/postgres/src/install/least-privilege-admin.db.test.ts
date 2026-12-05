import { describe, it } from "vitest";
import {
  leastPrivilegeLife,
  leastPrivilegeStore,
  leastPrivilegeStoreHandOver,
  noInheritUpgrade,
  serverUrl,
} from "../testing/index.ts";

/**
 * On DATABASE_URL's server (`facetdb-pg` is Postgres 17): FacetDB's whole life on a table run by an
 * admin with CREATEROLE and CREATEDB and no superuser, as Supabase's and Neon's are, each step's
 * rights read from the catalog (testing/least-privilege.ts). Since Postgres 16 such an admin holds
 * a role it creates with ADMIN OPTION only (not SET, not INHERIT, unless `createrole_self_grant`
 * says so): install's `grant <enqueue role> to current_user` is what lets it hand the trigger
 * functions over and attach them after their EXECUTE is taken from PUBLIC.
 */

describe("a CREATEROLE admin that is not a superuser runs every step", () => {
  it("inline: install, migrate with a question added, migrate --prune, uninstall, uninstall --purge", async () => {
    await leastPrivilegeLife(serverUrl(), "inline");
  });

  it("side-table: install, migrate with a question added, migrate --prune, uninstall, uninstall --purge", async () => {
    await leastPrivilegeLife(serverUrl(), "side-table");
  });

  it("the store's own step in a database of its own, for a login the admin made", async () => {
    await leastPrivilegeStore(serverUrl());
  });

  it("the store's step takes over a store DATABASE_URL's login made and owns", async () => {
    await leastPrivilegeStoreHandOver(serverUrl());
  });

  // In an earlier version the step granted the login to a NOINHERIT admin without INHERIT, and its
  // hand-over was refused ("must be owner of schema facetdb", 42501).
  it("NOINHERIT: the store's step takes over a store DATABASE_URL's login made and owns", async () => {
    await leastPrivilegeStoreHandOver(serverUrl(), { inherit: false });
  });

  // The step's grant changed the admin's own SET-only grant for the hand-over, and its revoke at
  // the end deleted it: the admin lost SET on the login. It gives it back as it found it now.
  it("the store's hand-over leaves the admin's own SET-only membership in the login as it was", async () => {
    await leastPrivilegeStoreHandOver(serverUrl(), {}, true);
  });

  it("NOINHERIT: the store's own step for a login the admin made", async () => {
    await leastPrivilegeStore(serverUrl(), { inherit: false });
  });

  // Before the grant said `with inherit true`, a NOINHERIT admin's install left EXECUTE on the
  // capture's functions with PUBLIC (its revokes took nothing back) and its next migrate was
  // refused at `create or replace function` ("must be owner of function enqueue", 42501).
  it("NOINHERIT, inline: every step, and EXECUTE on the capture's functions is taken from PUBLIC", async () => {
    await leastPrivilegeLife(serverUrl(), "inline", { inherit: false });
  });

  it("NOINHERIT, side-table: every step", async () => {
    await leastPrivilegeLife(serverUrl(), "side-table", { inherit: false });
  });

  it("NOINHERIT: an install made before the grant said its options converges on the next migrate", async () => {
    await noInheritUpgrade(serverUrl());
  });

  it("NOINHERIT: an install made before the grant said its options is uninstalled with no migrate before", async () => {
    await noInheritUpgrade(serverUrl(), "uninstall");
  });

  it("with createrole_self_grant 'set, inherit' on the admin's role: every step", async () => {
    await leastPrivilegeLife(serverUrl(), "inline", {
      settings: { createrole_self_grant: "set, inherit" },
    });
  });

  it("NOINHERIT and createrole_self_grant 'set, inherit': every step", async () => {
    await leastPrivilegeLife(serverUrl(), "inline", {
      inherit: false,
      settings: { createrole_self_grant: "set, inherit" },
    });
  });
});
