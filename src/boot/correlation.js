// Quasar boot: tag outgoing Cloud Functions requests with x-correlation-id.
import { installCorrelationFetch } from "src/utils/logger";

export default () => {
  installCorrelationFetch();
};
