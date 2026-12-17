export type Role = "buyer" | "seller" | "admin";
export type AccountStatus = "active" | "blocked";

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: Role;
  status: AccountStatus;
}
