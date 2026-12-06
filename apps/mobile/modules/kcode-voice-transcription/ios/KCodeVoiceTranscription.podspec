Pod::Spec.new do |s|
  s.name = 'KCodeVoiceTranscription'
  s.version = '1.0.0'
  s.summary = 'Local recording conversion for KCode dictation.'
  s.author = 'KCode Tools'
  s.homepage = 'https://kcode.local'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
  s.frameworks = 'AudioToolbox'
end
