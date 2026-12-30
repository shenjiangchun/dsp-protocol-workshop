/**
 * 登录跳转页的地址（决策 D179）：配置的登录页链接（DSP_LOGIN_URL）可以带 {back} 占位符，
 * 替换成登录成功后要回来的地址（URL 编码）；不带占位符就原样跳转（由登录页自己回到平台）。
 */
export function loginRedirectUrl(loginUrl: string, backUrl: string): string {
  return loginUrl.includes("{back}") ? loginUrl.split("{back}").join(encodeURIComponent(backUrl)) : loginUrl;
}
