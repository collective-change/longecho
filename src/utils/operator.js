/**
 * The accountable party for this deployment, read from configuration only.
 * Set VITE_OPERATOR_NAME in .env. It is deliberately never hardcoded: a clone
 * of this repository must not be able to name an operator who does not run it.
 */
export function getOperatorName(env = import.meta.env) {
  const name = typeof env?.VITE_OPERATOR_NAME === "string" ? env.VITE_OPERATOR_NAME.trim() : "";
  return name || "the operator of this site";
}
