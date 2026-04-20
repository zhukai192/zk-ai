import { NavLink, Outlet } from "react-router-dom";
import styles from "./RootLayout.module.less";

export default function RootLayout() {
  return (
    <div className={styles.root}>
      <nav className={styles.nav}>
        <NavLink
          to="/"
          end
          className={({ isActive }) =>
            [styles.link, isActive && styles.active].filter(Boolean).join(" ")
          }
        >
          Home
        </NavLink>
        <NavLink
          to="/page1"
          className={({ isActive }) =>
            [styles.link, isActive && styles.active].filter(Boolean).join(" ")
          }
        >
          Page1
        </NavLink>
      </nav>
      <Outlet />
    </div>
  );
}
