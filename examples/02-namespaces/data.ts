/** 예제 데이터 (commands/ 밖이라 명령어가 아님) */
export interface User {
  id: string
  name: string
  role: "admin" | "member"
}

export interface Order {
  id: string
  userId: string
  status: "open" | "shipped" | "cancelled"
  total: number
}

export const users: readonly User[] = [
  { id: "usr_1", name: "Ada Lovelace", role: "admin" },
  { id: "usr_2", name: "Grace Hopper", role: "member" },
  { id: "usr_3", name: "Alan Turing", role: "member" },
]

export const orders: readonly Order[] = [
  { id: "ord_1", userId: "usr_1", status: "open", total: 120 },
  { id: "ord_2", userId: "usr_2", status: "shipped", total: 45.5 },
  { id: "ord_3", userId: "usr_2", status: "open", total: 9.99 },
]
