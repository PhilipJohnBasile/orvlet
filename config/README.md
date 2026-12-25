# Bundled configuration

Desktop startup does not download client configuration or submit a device identifier. Help and issue-tracker links are part of the application code, and opening them is an explicit user action.

`provider/orvlet-builtin.json` contains model capabilities and optional provider templates. There are no built-in product-account providers or subscription plans. Personal provider settings are stored separately and preserved. Select the local template explicitly and enter the address/model served by your own runtime.

Desktop services read bundled rules directly. `ORVLET_BUILTIN_PROVIDER_CONFIG_FILE` can select another local file. No background provider-rule refresh is required.
