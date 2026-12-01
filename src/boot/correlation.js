// Quasar boot: tag outgoing Cloud Functions requests with x-correlation-id.
import { installCorrelationFetch } from "@/utils/logger";

export default () => {
  installCorrelationFetch();
};
