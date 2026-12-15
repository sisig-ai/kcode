import { makeSecretProviderDefinitionRegistry } from "@kcode/secret-provider-core/shared/definition";
import * as OnePassword from "@kcode/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
]);
