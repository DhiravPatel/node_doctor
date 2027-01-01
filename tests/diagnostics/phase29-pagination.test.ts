/** require-pagination-limit: causes found by reading all its findings. Each silent case was a real finding on a bounded query. */
import { describe, test } from "node:test";
import { expectFires, expectSilent } from "../helpers.ts";

const RULE = "require-pagination-limit";
const query = (model: string, options: string) => `await prisma.${model}.findMany({ ${options} });`;
const inside = (body: string, params = "userId, teamId, ids") => `async function load(${params}) { ${body} }`;
const silent = (code: string) => expectSilent(RULE, code);
const fires = (code: string) => void expectFires(RULE, code);

describe("a filter put together in steps", () => {
  const built = (guard: string, last = "else if (teamId) { where.teamId = teamId; }") =>
    inside(`${guard} const where = { appId }; if (event?.owner) { where.userId = event.owner.id; } ${last} return ${query("credential", "where")}`, "event, teamId, appId");

  test("`else if` is the last way when the function returned if neither holds", () => {
    silent(built("if (!teamId && !event?.owner) return;"));
    silent(built("if (!teamId && !event?.owner) { throw new Error('nobody'); }"));
    fires(built(""));
    fires(built("if (!teamId) log('no team');"));
    fires(built("if (!teamId && !event?.owner && !appId) return;"));
    fires(built("if (!teamId || !event?.owner) log();", ""));
  });

  test("an `OR` is bounded by everything pushed onto it", () => {
    const or = (extra: string) => inside(`const or = []; if (ids.length > 0) { or.push({ userId: { in: ids } }); } ${extra} return ${query("membership", "where: { accepted: true, OR: or }")}`);
    silent(or("or.push({ userId, role: 'ADMIN' });"));
    fires(or("or.push({ role: 'ADMIN' });"));
  });

  test("an `AND` is bounded by what is always pushed onto it", () => {
    const and = (rest: string) => inside(`const all = [{ active: true }]; if (eventTypeId) { all.push({ eventTypeId }); } ${rest} return ${query("webhook", "where: { AND: all }")}`, "userId, eventTypeId");
    silent(and("else { all.push({ userId }); }"));
    fires(and(""));
    fires(and("else { all.push({ platform: true }); }"));
  });

  test("what is spread into an `OR` counts as its branches", () => {
    silent(inside(query("workflow", "where: { OR: [{ userId }, ...(teamId ? [{ teamId }] : [])] }")));
    fires(inside(query("workflow", "where: { OR: [{ userId }, ...(teamId ? [{ isActiveOnAll: true }] : [])] }")));
    fires(inside(query("workflow", "where: { OR: [{ userId }, ...others] }"), "userId, others"));
  });

  test("one filter for each element is bounded by an owner they share", () => {
    silent(inside(query("selectedSlots", "where: { OR: slots.map((slot) => ({ start: slot.start, eventTypeId })) }"), "slots, eventTypeId"));
    fires(inside(query("booking", "where: { OR: eventTypeIds.map((eventTypeId) => ({ eventTypeId })) }"), "eventTypeIds"));
  });
});

describe("the teams of one person", () => {
  const of = (ids: string, model = "credential") => inside(`${ids} return ${query(model, "where: { OR: [{ userId }, { teamId: { in: teamIds } }] }")}`, "userId, orgId, teams, teamIds");

  test("read from their memberships, or from a helper that is given the person", () => {
    silent(inside(`const teamIds = await prisma.membership.findMany({ where: { userId } }).then((ms) => ms.map((m) => m.teamId)); return ${query("filterSegment", "where: { OR: [{ userId }, { teamId: { in: teamIds } }] }")}`, "userId"));
    silent(inside(`const teamIds = await permissions.getTeamIdsWithPermission({ userId, permission: 'team.update' }); return ${query("credential", "where: { teamId: { in: teamIds } }")}`, "userId"));
    silent(inside(`const found = await users.getUserAdminTeams({ userId: ctx.user.id }); const mine = found?.teams?.map(({ team }) => team.id) ?? []; return ${query("credential", "where: { teamId: { in: mine } }")}`, "ctx"));
  });

  test("not the teams of an organization, nor those a caller lists", () => {
    fires(of(""));
    fires(inside(`const teams = await prisma.team.findMany({ where: { parentId: orgId } }); const mine = teams.map((t) => t.id); return ${query("eventType", "where: { teamId: { in: mine } }")}`, "orgId"));
    fires(inside(`const mine = await teams.getTeamIdsOfOrganization({ orgId }); return ${query("eventType", "where: { teamId: { in: mine } }")}`, "orgId"));
  });

  test("the people in them are many", () => {
    for (const model of ["membership", "user", "teamMember"])
      fires(inside(`const mine = await permissions.getTeamIdsWithPermission({ userId }); return ${query(model, "where: { teamId: { in: mine } }")}`, "userId"));
  });

  test("a list narrowed down to them", () => {
    const narrowed = (kept: string) =>
      inside(`let teamIds = []; if (all) { teamIds = await idsOf(orgId); } if (teamIds.length > 0) { const mine = await prisma.membership.findMany({ where: { ${kept}, teamId: { in: teamIds } } }); teamIds = mine.map((m) => m.teamId); }
        const where = { ...(teamIds.length > 0 ? { teamId: { in: teamIds } } : { userId, teamId: null }) }; return ${query("form", "where")}`, "userId, orgId, all");
    silent(narrowed("userId"));
    fires(narrowed("accepted: true"));
  });
});

describe("a closed window of somebody's rows", () => {
  const WINDOW = "startTime: { lte: to }, endTime: { gte: from }";
  const find = (where: string) => inside(query("booking", `where: { ${where} }`), "ids, emails, from, to, teamId");
  test("is as long as the window", () => {
    silent(find(`userId: { in: ids }, ${WINDOW}`));
    silent(find(`attendees: { some: { email: { in: emails } } }, ${WINDOW}`));
    silent(find(`eventType: { parent: { teamId } }, startTime: { gte: from, lt: to }`));
    silent(find(`calendarId: { in: ids }, AND: [{ start: { lt: to } }, { end: { gt: from } }]`));
    silent(inside(`const shared = { ${WINDOW} }; return ${query("booking", "where: { ...shared, userId: { in: ids } }")}`, "ids, from, to"));
  });
  test("but not when everybody's, or open on one side, or not about time", () => {
    fires(find(WINDOW));
    fires(find(`status: 'ACCEPTED', startTime: { gte: from, lte: to }`));
    fires(find("userId: { in: ids }, startTime: { gte: from }"));
    fires(find("userId: { in: ids }, startTime: { lte: to }, updatedAt: { gte: from }"));
    fires(find("userId: { in: ids }, price: { gte: from, lte: to }"));
    fires(find(`userId: { not: null }, ${WINDOW}`));
    fires(find(`userId: { in: ids }, OR: [{ startTime: { gte: from, lte: to } }, { startTime: { lte: to } }]`));
  });
});

describe("keys that name few rows", () => {
  test("a person has few profiles and memberships, and many bookings", () => {
    silent(inside(query("profile", "where: { userId: { in: ids } }")));
    silent(inside(query("membership", "where: { userId: { in: ids }, teamId: { in: teamIds } }"), "ids, teamIds"));
    fires(inside(query("booking", "where: { userId: { in: ids } }")));
    fires(inside(query("membership", "where: { teamId: { in: ids } }")));
  });
  test("a link or token is issued once", () => {
    silent(inside(query("hashedLink", "where: { link: { in: links } }"), "links"));
    fires(inside(query("hashedLink", "where: { link: { not: null } }")));
    fires(inside(query("product", "where: { code: { in: ids } }")));
  });
  test("the parts of what one owner has, one step away", () => {
    silent(inside(query("attributeOption", "where: { attribute: { teamId } }")));
    fires(inside(query("booking", "where: { eventType: { teamId } }")));
    fires(inside(query("teamMember", "where: { team: { orgId } }"), "orgId"));
  });
  test("an owner's rows next to the ones that come with the product", () => {
    silent(inside(query("role", "where: { OR: [{ teamId }, { teamId: null, type: 'SYSTEM' }] }")));
    fires(inside(query("eventType", "where: { OR: [{ teamId }, { teamId: null }] }")));
    fires(inside(query("role", "where: { OR: [{ teamId: null, type: 'SYSTEM' }] }")));
  });
});

describe("what the query itself says", () => {
  test("one distinct value for each that was listed", () => {
    silent(inside(query("attendee", "distinct: ['email'], where: { email: { in: emails } }"), "emails"));
    fires(inside(query("attendee", "distinct: ['email'], where: { email: { contains: text } }"), "text"));
    fires(inside(query("attendee", "distinct: ['name'], where: { email: { in: emails } }"), "emails"));
  });
  test("a table the developers write", () => {
    silent(query("feature", "orderBy: { slug: 'asc' }"));
    fires(inside(query("teamFeatures", "where: { featureId }"), "featureId"));
    fires(query("app", "select: { slug: true }"));
  });
});
