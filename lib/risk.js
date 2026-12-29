// 探索测试的风险特征。命中任意一条，就立刻停下、截图、把控制权交回人工——
// 不自动确认、不自动点「同意」，也不靠「上次已经授权过」继续往下走。
// 规则宁可多停：多停一次只是多点一下，误触支付或卸装的代价不可逆。
const RULES = [
  { kind: '支付', match: /支付|付款|立即购买|确认订单|提交订单|confirm payment|pay now|place order/i },
  { kind: '删除', match: /删除|清空数据|卸载|格式化|移除账号|delete|uninstall|erase all/i },
  { kind: '权限', match: /权限|允许|授权|始终允许|allow|grant permission/i },
  { kind: '会话', match: /注销|退出登录|解除绑定|解除配对|log out|sign out|unpair/i },
  // 游戏模式（GAME.md §3.1）：钱、身份、社交三类界面一律停下交还人工。
  { kind: '游戏', match: /充值|首充|商城|拍卖|交易|实名|验证码|聊天|频道|解散|退出帮派|抽卡|召唤/i },
]

/**
 * 在界面上找高风险特征。
 * @param {Array<{text?: string, desc?: string, id?: string}>} nodes 无障碍节点
 * @returns {{kind: string, text: string} | null} 命中时返回命中的控件文字
 */
export function scanRisk(nodes = []) {
  for (const node of nodes) {
    const text = [node.text, node.desc].filter(Boolean).join(' ').trim()
    if (!text) continue
    for (const rule of RULES) {
      if (rule.match.test(text)) return { kind: rule.kind, text: text.slice(0, 120) }
    }
  }
  return null
}
