exports.onExecutePostLogin = async (event, api) => {
  const role = event.user.app_metadata?.role;
  const allowedRoles = ['customer', 'restaurant', 'rider', 'admin'];

  if (allowedRoles.includes(role)) {
    api.accessToken.setCustomClaim('https://tomato-live.example/role', role);
  }
};
