import type { SceneViewLight, SceneViewLighting } from '@pascal-app/core/agent-operations'
import useViewer from '../../store/use-viewer'
import type { Weather } from './sky'
import type { TimeOfDay } from './solar'

/** The viewer's own time and weather for each light a view can name. */
const LIGHTS: Record<SceneViewLighting, { timeOfDay: TimeOfDay; weather: Weather }> = {
  day: { timeOfDay: 'midday', weather: 'fair' },
  overcast: { timeOfDay: 'midday', weather: 'overcast' },
  sunset: { timeOfDay: 'golden', weather: 'fair' },
  dusk: { timeOfDay: 'blue', weather: 'fair' },
  night: { timeOfDay: 'night', weather: 'clear' },
}

/**
 * The scene lit as a picture asks, until the returned function puts the light back. What the
 * picture does not ask for stays as it is.
 */
export function temporarilyLightForCapture({
  lighting,
  sun,
  exposure,
}: SceneViewLight): () => void {
  const viewer = useViewer.getState()
  const { timeOfDay, timeOfDayMinutes, skyLive, weather, pictureLight } = viewer
  if (lighting) {
    viewer.setTimeOfDay(LIGHTS[lighting].timeOfDay)
    viewer.setWeather(LIGHTS[lighting].weather)
  }
  if (sun && 'minutes' in sun) viewer.setTimeOfDayMinutes(sun.minutes)
  useViewer.setState({
    pictureLight: { sun: sun && 'azimuth' in sun ? sun : null, exposure: exposure ?? 0 },
  })
  return () => {
    useViewer.setState({ timeOfDay, timeOfDayMinutes, skyLive, weather, pictureLight })
  }
}
