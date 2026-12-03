//import { parse } from "mathjs";

export { classifyInfluencers, getBlockingAppearances };

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function classifyInfluencers(payload) {
  const thisNode = payload.thisNode || {};

  const formulaExists =
    typeof thisNode.sysFormula !== "undefined" &&
    thisNode.sysFormula !== null &&
    thisNode.sysFormula !== "";

  const used = [];
  const blocking = [];
  const influencers = Array.isArray(thisNode.influencers)
    ? thisNode.influencers
    : [];

  if (formulaExists) {
    const sysFormula = String(thisNode.sysFormula);
    influencers.forEach(function(influencerId) {
      if (!influencerId) return;
      const refRegex = new RegExp(
        "\\$" + escapeRegex(influencerId) + "(?![\\p{L}\\p{N}_])",
        "u"
      );
      if (refRegex.test(sysFormula)) used.push(influencerId);
      if (getBlockingAppearances(sysFormula, influencerId) > 0) {
        blocking.push(influencerId);
      }
    });
  }

  // unused influencers = all influencers - used influencers
  const unused = influencers.filter(el => !used.includes(el));
  const isSelfBlocking = Boolean(
    formulaExists &&
      thisNode.id &&
      getBlockingAppearances(String(thisNode.sysFormula), thisNode.id) > 0
  );

  return {
    blocking,
    unused,
    isSelfBlocking
  };
}

function getBlockingAppearances(sysFormula, influencerId) {
  if (!sysFormula || !influencerId) return 0;
  const escapedId = escapeRegex(influencerId);
  const $influencerIdRegExp = new RegExp(
    "\\$" + escapedId + "(?![\\p{L}\\p{N}_])",
    "gu"
  );
  const delay$influencerIdRegExp = new RegExp(
    "delay\\(\\s*\\$" + escapedId + "(?![\\p{L}\\p{N}_])\\s*,",
    "gu"
  );
  const totalAppearances = (sysFormula.match($influencerIdRegExp) || []).length;
  const delayedAppearances = (sysFormula.match(delay$influencerIdRegExp) || [])
    .length;
  return Math.max(0, totalAppearances - delayedAppearances);
}
