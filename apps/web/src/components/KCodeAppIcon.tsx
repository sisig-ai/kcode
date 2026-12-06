// The production icon, as GitHub shows the KCode app, whatever this build's channel.
import appIconUrl from "../../../../assets/prod/kcode-black-web-apple-touch-180.png";

export function KCodeAppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
